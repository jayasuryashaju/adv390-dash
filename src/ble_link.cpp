#include <NimBLEDevice.h>
#include <Update.h>
#include "config.h"
#include "capture.h"
#include "ble_link.h"

// Frames notification layout (little endian), see README "Bluetooth protocol":
//   [0] packet type 0x01, then records of
//   u32 id | 0x80000000 extended | 0x40000000 remote
//   u32 device time, microseconds since boot (low 32 bits)
//   u16 frames of this ID represented by the record (1 in raw mode)
//   u8  dlc, then dlc payload bytes (none for remote frames)
namespace {
constexpr uint8_t PACKET_FRAMES = 0x01;
constexpr size_t RECORD_HEADER = 11;
constexpr uint8_t CMD_START = 0x01, CMD_STOP = 0x02, CMD_MODE = 0x03;
constexpr uint8_t OTA_BEGIN = 0x10, OTA_DATA = 0x11, OTA_FINISH = 0x12, OTA_ABORT = 0x13;
constexpr uint8_t OTA_RSP_BEGIN = 0x80, OTA_RSP_ACK = 0x81, OTA_RSP_DONE = 0x82, OTA_RSP_ERR = 0x83;

NimBLEServer* server = nullptr;
NimBLECharacteristic* framesChar = nullptr;
NimBLECharacteristic* statusChar = nullptr;
NimBLECharacteristic* otaChar = nullptr;
volatile bool clientConnected = false;
volatile bool freshClient = false;
volatile uint16_t payloadLimit = 20; // ATT MTU - 3; Web Bluetooth usually negotiates far more.
volatile uint32_t linkDropped = 0;  // Notifications the BLE stack could not queue.
uint64_t rawSkipped = 0;            // Raw frames overwritten in the ring before BLE sent them.

// Commands arrive on the NimBLE host task and are executed from loop().
volatile uint8_t pendingCommand = 0;
volatile uint32_t pendingArgument = 0;

// BLE OTA state (staged in callback, written to flash from loop()).
portMUX_TYPE otaMux = portMUX_INITIALIZER_UNLOCKED;
uint8_t otaStage[256];
size_t otaStageLen = 0;
volatile bool otaStageReady = false;
volatile bool otaAbortPending = false;
bool otaActive = false;
uint32_t otaTotal = 0, otaWritten = 0, otaExpectedCrc = 0, otaRunningCrc = 0;

uint32_t crc32Update(uint32_t crc, const uint8_t* data, size_t len) {
  crc = ~crc;
  for (size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (int b = 0; b < 8; ++b) {
      crc = (crc & 1) ? (crc >> 1) ^ 0xEDB88320u : (crc >> 1);
    }
  }
  return ~crc;
}

uint32_t get32(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) |
         (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) |
         (static_cast<uint32_t>(p[3]) << 24);
}

void put32To(uint8_t* p, uint32_t v) {
  p[0] = v & 0xff;
  p[1] = (v >> 8) & 0xff;
  p[2] = (v >> 16) & 0xff;
  p[3] = (v >> 24) & 0xff;
}

void notifyOtaStatus(uint8_t type, uint8_t code, uint32_t value = 0) {
  if (!otaChar || !otaChar->getSubscribedCount()) return;
  uint8_t msg[6] = { type, code, 0, 0, 0, 0 };
  put32To(msg + 2, value);
  otaChar->setValue(msg, sizeof(msg));
  otaChar->notify();
}

void notifyOtaAck(uint32_t nextOffset) {
  if (!otaChar || !otaChar->getSubscribedCount()) return;
  uint8_t msg[5] = { OTA_RSP_ACK, 0, 0, 0, 0 };
  put32To(msg + 1, nextOffset);
  otaChar->setValue(msg, sizeof(msg));
  otaChar->notify();
}

uint8_t packet[256];
size_t packetLength = 1;
Frame scratch[Config::MAX_IDS];
uint64_t rawCursor = 0;
uint32_t lastChangesAt = 0, lastStatusAt = 0;

void flush() {
  if (packetLength <= 1) return;
  packet[0] = PACKET_FRAMES;
  framesChar->setValue(packet, packetLength);
  framesChar->notify();
  packetLength = 1;
}

void put32(uint32_t value) {
  for (int i = 0; i < 4; ++i) packet[packetLength++] = value >> (8 * i);
}

void append(const Frame& frame) {
  const uint8_t dlc = frame.remote ? 0 : frame.dlc;
  const size_t limit = min<size_t>(payloadLimit, sizeof(packet));
  if (packetLength + RECORD_HEADER + dlc > limit) flush();
  put32(frame.id | (frame.extended ? 0x80000000u : 0) | (frame.remote ? 0x40000000u : 0));
  put32(static_cast<uint32_t>(frame.us));
  packet[packetLength++] = frame.count & 0xff;
  packet[packetLength++] = frame.count >> 8;
  packet[packetLength++] = frame.dlc;
  memcpy(packet + packetLength, frame.data, dlc);
  packetLength += dlc;
}

class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer* s, ble_gap_conn_desc* desc) override {
    clientConnected = true;
    freshClient = true;
    // 7.5–15 ms interval: several notifications per interval keeps latency low.
    s->updateConnParams(desc->conn_handle, 6, 12, 0, 400);
  }
  void onDisconnect(NimBLEServer*, ble_gap_conn_desc*) override {
    clientConnected = false;
    payloadLimit = 20;
    otaAbortPending = true;
  }
  void onMTUChange(uint16_t mtu, ble_gap_conn_desc*) override {
    payloadLimit = mtu > 3 ? mtu - 3 : 20;
  }
};

class ControlCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c) override {
    const NimBLEAttValue value = c->getValue();
    const uint8_t* d = value.data();
    if (value.length() == 5 && d[0] == CMD_START) {
      pendingArgument = d[1] | d[2] << 8 | d[3] << 16 | static_cast<uint32_t>(d[4]) << 24;
      pendingCommand = CMD_START;
    } else if (value.length() == 1 && d[0] == CMD_STOP) {
      pendingCommand = CMD_STOP;
    } else if (value.length() == 2 && d[0] == CMD_MODE && d[1] <= 1) {
      pendingArgument = d[1];
      pendingCommand = CMD_MODE;
    }
  }
};

class FramesCallbacks : public NimBLECharacteristicCallbacks {
  void onStatus(NimBLECharacteristic*, Status status, int) override {
    if (status == Status::ERROR_GATT) ++linkDropped;
  }
};

class OtaCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c) override {
    const NimBLEAttValue value = c->getValue();
    if (value.length() == 0 || value.length() > sizeof(otaStage)) return;
    portENTER_CRITICAL(&otaMux);
    if (!otaStageReady) {
      memcpy(otaStage, value.data(), value.length());
      otaStageLen = value.length();
      otaStageReady = true;
    }
    portEXIT_CRITICAL(&otaMux);
  }
};

void processOta() {
  if (otaAbortPending) {
    otaAbortPending = false;
    if (otaActive) {
      Update.abort();
      otaActive = false;
    }
    portENTER_CRITICAL(&otaMux);
    otaStageReady = false;
    portEXIT_CRITICAL(&otaMux);
  }
  if (!otaStageReady) return;

  uint8_t buf[256];
  size_t len = 0;
  portENTER_CRITICAL(&otaMux);
  if (otaStageReady) {
    len = otaStageLen;
    memcpy(buf, otaStage, len);
    otaStageReady = false;
  }
  portEXIT_CRITICAL(&otaMux);
  if (!len) return;

  const uint8_t op = buf[0];
  if (op == OTA_BEGIN && len == 9) {
    if (otaActive) { Update.abort(); otaActive = false; }
    Capture::stop();
    otaTotal = get32(buf + 1);
    otaExpectedCrc = get32(buf + 5);
    otaWritten = 0;
    otaRunningCrc = 0;
    if (otaTotal == 0 || !Update.begin(otaTotal, U_FLASH)) {
      notifyOtaStatus(OTA_RSP_BEGIN, 1, 0);
      return;
    }
    otaActive = true;
    const uint32_t maxChunk = payloadLimit > 5 ? min<uint32_t>(payloadLimit - 5, 240) : 15;
    notifyOtaStatus(OTA_RSP_BEGIN, 0, maxChunk);
  } else if (op == OTA_DATA && len > 5) {
    if (!otaActive) { notifyOtaStatus(OTA_RSP_ERR, 2, 0); return; }
    const uint32_t offset = get32(buf + 1);
    const size_t dataLen = len - 5;
    if (offset != otaWritten) {
      notifyOtaAck(otaWritten);
      return;
    }
    if (otaWritten + dataLen > otaTotal) {
      Update.abort(); otaActive = false;
      notifyOtaStatus(OTA_RSP_ERR, 3, otaWritten);
      return;
    }
    if (Update.write(buf + 5, dataLen) != dataLen) {
      Update.abort(); otaActive = false;
      notifyOtaStatus(OTA_RSP_ERR, 4, otaWritten);
      return;
    }
    otaRunningCrc = crc32Update(otaRunningCrc, buf + 5, dataLen);
    otaWritten += dataLen;
    notifyOtaAck(otaWritten);
  } else if (op == OTA_FINISH && len == 1) {
    if (!otaActive) { notifyOtaStatus(OTA_RSP_DONE, 1, 0); return; }
    if (otaWritten != otaTotal || otaRunningCrc != otaExpectedCrc || !Update.end(true)) {
      Update.abort(); otaActive = false;
      notifyOtaStatus(OTA_RSP_DONE, 2, otaWritten);
      return;
    }
    otaActive = false;
    notifyOtaStatus(OTA_RSP_DONE, 0, otaWritten);
    delay(400);
    ESP.restart();
  } else if (op == OTA_ABORT) {
    if (otaActive) { Update.abort(); otaActive = false; }
    notifyOtaStatus(OTA_RSP_DONE, 3, otaWritten);
  }
}

void runCommand() {
  const uint8_t command = pendingCommand;
  if (!command) return;
  pendingCommand = 0;
  if (command == CMD_START) Capture::start(pendingArgument);
  else if (command == CMD_STOP) Capture::stop();
  else if (command == CMD_MODE) {
    Capture::setMode(pendingArgument ? Capture::Mode::Raw : Capture::Mode::Changes);
    rawCursor = Capture::latestSequence();
  }
  lastStatusAt = 0; // Publish the new state immediately.
}
}

namespace BleLink {
bool connected() { return clientConnected; }

void begin() {
  NimBLEDevice::init(Config::BLE_NAME);
  NimBLEDevice::setPower(ESP_PWR_LVL_P9);
  NimBLEDevice::setMTU(247);
  server = NimBLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  NimBLEService* service = server->createService(Config::SERVICE_UUID);
  framesChar = service->createCharacteristic(Config::FRAMES_UUID, NIMBLE_PROPERTY::NOTIFY);
  framesChar->setCallbacks(new FramesCallbacks());
  statusChar = service->createCharacteristic(Config::STATUS_UUID, NIMBLE_PROPERTY::READ);
  service->createCharacteristic(Config::CONTROL_UUID, NIMBLE_PROPERTY::WRITE)->setCallbacks(new ControlCallbacks());
  otaChar = service->createCharacteristic(
      Config::OTA_UUID,
      NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR | NIMBLE_PROPERTY::NOTIFY);
  otaChar->setCallbacks(new OtaCallbacks());
  service->start();
  NimBLEAdvertising* advertising = NimBLEDevice::getAdvertising();
  advertising->addServiceUUID(Config::SERVICE_UUID);
  advertising->setScanResponse(true);
  advertising->start();
}

void update() {
  processOta();
  if (otaActive) return;
  runCommand();
  const uint32_t now = millis();
  if (!clientConnected) return;
  if (now - lastStatusAt >= 250) {
    statusChar->setValue(Capture::statusJson(linkDropped, rawSkipped));
    lastStatusAt = now;
  }
  if (freshClient) {
    freshClient = false;
    rawCursor = Capture::latestSequence();
    Capture::copyChanges(scratch, Config::MAX_IDS); // Discard counts from before the client arrived.
  }
  if (!framesChar->getSubscribedCount()) return;

  if (Capture::mode() == Capture::Mode::Raw) {
    // Bounded per call so commands and status stay responsive on a busy bus.
    uint64_t lost = 0;
    const size_t count = Capture::copyRaw(rawCursor, scratch, 48, lost);
    rawSkipped += lost;
    for (size_t i = 0; i < count; ++i) append(scratch[i]);
    flush();
  } else if (now - lastChangesAt >= Config::CHANGES_PERIOD_MS) {
    lastChangesAt = now;
    const size_t count = Capture::copyChanges(scratch, Config::MAX_IDS);
    for (size_t i = 0; i < count; ++i) append(scratch[i]);
    flush();
  }
}
}
