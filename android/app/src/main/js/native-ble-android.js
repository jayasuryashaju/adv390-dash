// window.NativeBle for the Bike Dash Android app: the same calls the iPhone app's Capacitor BLE plugin offers,
// carried out by the app's NativeBle class (window.BikeDashBle). The build puts this file before app.js.
(() => {
  const host = window.BikeDashBle;
  if (!host) return;
  let seq = 0;
  const pending = new Map();
  const listeners = new Map();
  const onDisconnect = new Map();
  const call = (method, ...args) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    host.call(id, method, JSON.stringify(args));
  });
  const toBase64 = view => {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    let text = '';
    for (const b of bytes) text += String.fromCharCode(b);
    return btoa(text);
  };
  const toView = base64 => {
    const text = atob(base64);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    return new DataView(bytes.buffer);
  };
  const key = (id, service, characteristic) => `${id}|${service}|${characteristic}`.toLowerCase();

  // Called by the app.
  window.__bikeDashBle = {
    resolve(id, value) {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      p.resolve(value && typeof value.base64 === 'string' ? toView(value.base64) : value);
    },
    reject(id, name, message) {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      const error = new Error(message);
      error.name = name;
      p.reject(error);
    },
    // A batch of notifications for one stream, oldest first (the app hands them over every 40 ms).
    notify(stream, batch) {
      const listener = listeners.get(stream);
      if (!listener) return;
      for (const base64 of Array.isArray(batch) ? batch : [batch]) listener(toView(base64));
    },
    disconnected(id) {
      const callback = onDisconnect.get(id);
      onDisconnect.delete(id);
      callback?.(id);
    },
  };

  window.NativeBle = {
    // The bike unit connects to its reader by itself (app.js reads this).
    autoConnect: true,
    initialize: () => call('initialize'),
    requestDevice: options => call('requestDevice', options?.services ?? [], options?.namePrefix ?? ''),
    connect: (id, disconnected) => {
      if (disconnected) onDisconnect.set(id, disconnected);
      return call('connect', id);
    },
    startNotifications: (id, service, characteristic, callback) => {
      listeners.set(key(id, service, characteristic), callback);
      return call('startNotifications', id, service, characteristic);
    },
    read: (id, service, characteristic) => call('read', id, service, characteristic),
    write: (id, service, characteristic, view) => call('write', id, service, characteristic, toBase64(view)),
    disconnect: id => call('disconnect', id),
  };
})();
