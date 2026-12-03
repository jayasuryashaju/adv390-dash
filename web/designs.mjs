// Cluster designs. Sweep, Calm and Rally are fixed drawings in index.html. Classic dial, Minimal and Race are drawn
// here for the exact size of the screen (one SVG user unit = one CSS pixel), wide or tall, so they always fill it.
// Everything they show is bound the same way as the fixed drawings (data-bind, data-meter, data-alert...), so app.js
// fills all six with one loop. data-slot boxes show the rider's chosen values (the ride-screen tiles) in order.

export const DESIGNS = [
  { id: 'street', name: 'Sweep', note: 'A glowing rev line that climbs and bends, italic speed.' },
  { id: 'rain', name: 'Calm', note: 'Hairline rev bars, light figures, a ring round the gear.' },
  { id: 'offroad', name: 'Rally', note: 'Straight rev bar, big boxed gear, fuel and coolant at the edges.' },
  { id: 'dial', name: 'Classic dial', note: 'A round rev counter with a needle, speed inside, your values beside it.', drawn: true },
  { id: 'minimal', name: 'Minimal', note: 'Flat and light: a thin rev bar, huge speed, rounded value cards.', drawn: true },
  { id: 'race', name: 'Race', note: 'Shift lights across the top, boxed gear, data cells like a race dash.', drawn: true }
];
export const DESIGN_DEFAULT = { Street: 'street', Rain: 'rain', Offroad: 'offroad' };
export const SLOTS = 4;

const n = v => Math.round(v * 10) / 10;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const attrs = o => Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== false)
  .map(([k, v]) => `${k}="${typeof v === 'number' ? n(v) : v}"`).join(' ');
const text = (o, content = '--') => `<text ${attrs(o)}>${content}</text>`;
const rect = o => `<rect ${attrs(o)}/>`;
const use = (href, x, y, s, extra = {}) => `<use ${attrs({ href, x, y, width: s, height: s, ...extra })}/>`;

// A value box: the label on top, the figure and unit at the bottom. Tapping a trip value opens Trips.
function slot(i, x, y, w, h, { card = 'slot-card', r = 6 } = {}) {
  const p = clamp(Math.min(w, h) * 0.12, 4, 16);
  const lbl = clamp(h * 0.19, 10, 20), val = Math.max(14, Math.min(h * 0.5, (w - 2 * p) / 3.1));
  return `<g class="slot" data-slot="${i}" data-w="${n(w - 2 * p)}">${card ? rect({ class: card, x, y, width: w, height: h, rx: r }) : ''}` +
    text({ class: 'slot-lbl', x: x + p, y: y + p + lbl * 0.8, 'font-size': lbl }, '') +
    `<text ${attrs({ class: 'slot-val', x: x + p, y: y + h - p, 'font-size': val })}><tspan class="v">--</tspan><tspan class="u" ${attrs({ 'font-size': val * 0.42, dx: val * 0.12 })}></tspan></text></g>`;
}
function slotGrid(x, y, w, h, gap, opts) {
  const cols = w / h > 3.2 || h < 90 ? 4 : 2, rows = SLOTS / cols;
  const cw = (w - gap * (cols - 1)) / cols, ch = (h - gap * (rows - 1)) / rows;
  let s = '';
  for (let i = 0; i < SLOTS; i++) s += slot(i, x + (i % cols) * (cw + gap), y + Math.floor(i / cols) * (ch + gap), cw, ch, opts);
  return s;
}
// Ride mode and rider aids as rows: icon, label, value on the right.
function statusRows(x, y, w, h, { fuel = true } = {}) {
  const rows = fuel ? 5 : 4, rh = h / rows, f = clamp(rh * 0.5, 11, 34), ic = f * 1.1;
  const row = (k, icon, label, bind, alert) => {
    const cy = y + rh * (k + 0.5);
    return `<g${alert ? ` data-alert="${alert}"` : ''}>${use(icon, x, cy - ic / 2, ic)}${text({ class: 'lbl', x: x + ic * 1.35, y: cy + f * 0.36, 'font-size': f * 0.82 }, label)}` +
      `${text({ class: 'val', x: x + w, y: cy + f * 0.36, 'font-size': f, 'text-anchor': 'end', 'data-bind': bind })}</g>`;
  };
  let s = `<g>${use('#i-motorcycle', x, y + rh / 2 - ic / 2, ic, { 'data-mode-icon': '' })}` +
    `${text({ class: 'mode-name', x: x + ic * 1.35, y: y + rh / 2 + f * 0.38, 'font-size': f * 1.08, 'data-bind': 'rideMode' })}</g>`;
  s += row(1, '#t-tc', 'TC', 'traction', 'traction') + row(2, '#t-abs', 'ABS', 'abs', 'abs') + row(3, '#t-qs', 'Shifter', 'qs', 'qs');
  if (fuel) {
    const cy = y + rh * 4.5, bw = Math.max(20, w - ic * 1.35 - f * 3.4);
    s += use('#i-gas-pump', x, cy - ic / 2, ic) +
      rect({ class: 'track', x: x + ic * 1.35, y: cy - f * 0.14, width: bw, height: f * 0.28, rx: f * 0.14 }) +
      rect({ class: 'fill fuel-fill', 'data-meter': 'fuel', x: x + ic * 1.35, y: cy - f * 0.14, width: bw, height: f * 0.28, rx: f * 0.14 }) +
      `<text ${attrs({ class: 'val', x: x + w, y: cy + f * 0.36, 'font-size': f, 'text-anchor': 'end' })}><tspan data-bind="fuel">--</tspan><tspan class="unit" ${attrs({ 'font-size': f * 0.6, dx: 3 })}>L</tspan></text>`;
  }
  return s;
}
function gearCard(x, y, w, h, cls = 'gear-card', r = 12) {
  const cap = clamp(h * 0.1, 10, 24), g = Math.min(h * 0.72, w * 0.95);
  return rect({ class: cls, x, y, width: w, height: h, rx: r }) +
    text({ class: 'cap', x: x + w / 2, y: y + cap * 1.3, 'font-size': cap, 'text-anchor': 'middle' }, 'GEAR') +
    text({ class: 'gear', x: x + w / 2, y: y + h / 2 + cap * 0.5 + g * 0.36, 'font-size': g, 'text-anchor': 'middle', 'data-bind': 'gear' });
}
const uncal = (x, y, size, anchor = 'middle') => text({ class: 'uncal', x, y, 'font-size': size, 'text-anchor': anchor, 'data-show': 'uncal' }, 'Auto-calibrating speed…');

// ---------------------------------------------------------------------------------------------------------------
// Classic dial: a round rev counter, 0 at the lower left, needle and lit arc, red from the warning revs.
// ---------------------------------------------------------------------------------------------------------------
function dialFace(cx, cy, R, revMax, revWarn) {
  const A0 = -135, A1 = 135, ang = v => A0 + (A1 - A0) * v / revMax;
  const P = (a, r) => [cx + r * Math.sin(a * Math.PI / 180), cy - r * Math.cos(a * Math.PI / 180)];
  const arc = (a0, a1, r) => { const [x0, y0] = P(a0, r), [x1, y1] = P(a1, r); return `M${n(x0)},${n(y0)}A${n(r)},${n(r)} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${n(x1)},${n(y1)}`; };
  const band = R * 0.055, rb = R * 0.9;
  let s = `<circle ${attrs({ class: 'dial-face', cx, cy, r: R })}/>`;
  s += `<path ${attrs({ class: 'dial-track', d: arc(A0, A1, rb), 'stroke-width': band })}/>`;
  s += `<path ${attrs({ class: 'dial-red', d: arc(ang(revWarn), A1, rb), 'stroke-width': band })}/>`;
  s += `<path ${attrs({ class: 'dial-lit', d: arc(A0, A1, rb), 'stroke-width': band, pathLength: 1, 'stroke-dasharray': '0 1', 'data-arc': '' })}/>`;
  for (let v = 0; v <= revMax; v += 500) {
    const major = v % 1000 === 0, a = ang(v), [x1, y1] = P(a, R * 0.85), [x2, y2] = P(a, R * (major ? 0.75 : 0.8));
    const tone = v >= revWarn ? ' hot' : '';
    s += `<line ${attrs({ class: `tick${major ? '' : ' minor'}${tone}`, x1, y1, x2, y2, 'stroke-width': major ? R * 0.022 : R * 0.012 })}/>`;
    if (major) { const [tx, ty] = P(a, R * 0.62); s += text({ class: `dial-num${tone}`, x: tx, y: ty + R * 0.045, 'font-size': R * 0.12, 'text-anchor': 'middle' }, v / 1000); }
  }
  const w = R * 0.035;
  s += `<g class="needle" data-needle data-a0="${A0}" data-a1="${A1}" data-max="${revMax}" style="transform-origin: ${n(cx)}px ${n(cy)}px">` +
    `<polygon points="${[[cx - w, cy], [cx - w * 0.3, cy - R * 0.86], [cx + w * 0.3, cy - R * 0.86], [cx + w, cy], [cx, cy + R * 0.14]].map(p => p.map(n).join(',')).join(' ')}"/></g>`;
  s += `<circle ${attrs({ class: 'hub', cx, cy, r: R * 0.075 })}/>`;
  s += text({ class: 'cap', x: cx, y: cy - R * 0.3, 'font-size': R * 0.062, 'text-anchor': 'middle' }, '×1000 r/min');
  s += text({ class: 'speed', x: cx, y: cy + R * 0.55, 'font-size': R * 0.42, 'text-anchor': 'middle', 'data-bind': 'speed' });
  s += text({ class: 'unit-lg', x: cx, y: cy + R * 0.68, 'font-size': R * 0.08, 'text-anchor': 'middle' }, 'km/h');
  s += uncal(cx, cy + R * 0.79, R * 0.05);
  return s;
}
function dial(W, H, { revMax, revWarn }) {
  const wide = W / H >= 1.25, pad = Math.max(6, Math.min(W, H) * 0.035);
  let s = '';
  if (wide) {
    const R = Math.min(H / 2 - pad, W * 0.27), cx = pad + R, cy = H / 2;
    s += dialFace(cx, cy, R, revMax, revWarn);
    const px = cx + R + pad * 1.6, pw = W - pad - px, py = pad, ph = H - 2 * pad;
    const topH = ph * 0.5, gw = Math.min(topH * 0.82, pw * 0.36);
    s += gearCard(px, py, gw, topH);
    s += statusRows(px + gw + pad * 1.4, py, pw - gw - pad * 1.4, topH);
    s += slotGrid(px, py + topH + pad, pw, ph - topH - pad, pad);
  } else {
    const R = Math.min(W / 2 - pad, H * 0.27), cx = W / 2, cy = pad + R;
    s += dialFace(cx, cy, R, revMax, revWarn);
    const py = cy + R + pad * 1.4, pw = W - 2 * pad, ph = H - pad - py;
    const topH = Math.min(ph * 0.42, pw * 0.42), gw = topH * 0.82;
    s += gearCard(pad, py, gw, topH);
    s += statusRows(pad + gw + pad * 1.4, py, pw - gw - pad * 1.4, topH);
    s += slotGrid(pad, py + topH + pad, pw, ph - topH - pad, pad);
  }
  return s;
}

// ---------------------------------------------------------------------------------------------------------------
// Minimal: phone-widget style. Thin rounded rev bar, status chips, a huge light speed, rounded cards.
// ---------------------------------------------------------------------------------------------------------------
function chips(x, y, h0, maxW) {
  const items = [['mode', 'rideMode', null], ['TC', 'traction', 'traction'], ['ABS', 'abs', 'abs'], ['QS', 'qs', 'qs']];
  const width = (label, f) => (label === 'mode' ? f * 6.4 : f * (label.length * 0.75 + 3.6));
  // All four chips always show: a narrow screen makes them smaller rather than dropping any.
  const need = items.reduce((sum, [label]) => sum + width(label, h0 * 0.46) + h0 * 0.3, -h0 * 0.3);
  const h = h0 * Math.min(1, maxW / need), f = h * 0.46;
  let s = '', cx = x;
  for (const [label, bind, alert] of items) {
    const w = width(label, f);
    s += `<g class="chip"${alert ? ` data-alert="${alert}"` : ''}>${rect({ class: 'chip-bg', x: cx, y, width: w, height: h, rx: h / 2 })}`;
    s += label === 'mode'
      ? use('#i-motorcycle', cx + h * 0.28, y + h * 0.2, h * 0.6, { 'data-mode-icon': '' }) + text({ class: 'chip-val mode-name', x: cx + h * 1.02, y: y + h * 0.66, 'font-size': f, 'data-bind': bind })
      : text({ class: 'chip-lbl', x: cx + h * 0.42, y: y + h * 0.66, 'font-size': f * 0.82 }, label) + text({ class: 'chip-val', x: cx + w - h * 0.4, y: y + h * 0.66, 'font-size': f, 'text-anchor': 'end', 'data-bind': bind });
    s += '</g>';
    cx += w + h * 0.3;
  }
  return s;
}
// Fuel, range, coolant and lean: the label and the figure on one line each, so short rows still read.
function infoList(x, y, w, h) {
  let items = [['Fuel', 'fuel', 'L', 'fuel'], ['Range', 'range', 'km'], ['Coolant', 'coolant', '°C', 'coolant'], ['Lean', 'leanDeg', '']];
  if (h / items.length < 30) items = items.slice(0, 3);
  const rh = h / items.length, f = clamp(Math.min(rh * 0.56, w / 6), 11, 32);
  return items.map(([label, bind, unit, alert], k) => {
    const by = y + rh * k + rh / 2 + f * 0.36;
    return `<g${alert ? ` data-alert="${alert}"` : ''}>${text({ class: 'cap', x, y: by, 'font-size': f * 0.62 }, label)}` +
      `<text ${attrs({ class: 'val', x: x + w, y: by, 'font-size': f, 'text-anchor': 'end' })}><tspan data-bind="${bind}">--</tspan>${unit ? `<tspan class="unit" ${attrs({ 'font-size': f * 0.6, dx: 3 })}>${unit}</tspan>` : ''}</text></g>`;
  }).join('');
}
function minimal(W, H, { revMax, revWarn }) {
  const wide = W / H >= 1.25, pad = Math.max(8, Math.min(W, H) * 0.04), gap = pad * 0.7;
  const barH = clamp(H * 0.03, 6, 16), barW = W - 2 * pad;
  let s = rect({ class: 'mini-track', x: pad, y: pad, width: barW, height: barH, rx: barH / 2 }) +
    rect({ class: 'mini-warn', x: pad + barW * revWarn / revMax, y: pad, width: barW * (1 - revWarn / revMax), height: barH, rx: barH / 2 }) +
    rect({ class: 'fill mini-fill', 'data-meter': 'rpm', x: pad, y: pad, width: barW, height: barH, rx: barH / 2 });
  const chipH = clamp(H * 0.085, 24, 40), chipY = pad + barH + gap;
  const rpmF = chipH * 0.62;
  const rpm = (x, y, f, anchor) => `<text ${attrs({ class: 'val mini-rpm', x, y, 'font-size': f, 'text-anchor': anchor })}><tspan data-bind="rpm">--</tspan><tspan class="unit" ${attrs({ 'font-size': f * 0.6, dx: 4 })}>rpm</tspan></text>`;
  // Lying down the revs sit at the end of the chip row; standing up the chips get the full width and the revs go under the speed.
  if (wide) s += rpm(W - pad, chipY + chipH * 0.72, rpmF, 'end');
  s += chips(pad, chipY, chipH, wide ? barW - rpmF * 5 : barW);
  const top = chipY + chipH + gap;
  if (wide) {
    const slotsH = clamp(H * 0.27, 54, 170), slotsY = H - pad - slotsH, mainH = slotsY - gap - top;
    const gs = Math.min(mainH, W * 0.24), gx = W - pad - gs;
    s += gearCard(gx, top, gs, mainH, 'mini-card', Math.min(gs, mainH) * 0.16);
    const avail = gx - gap - pad, infoW = clamp(avail * 0.3, 0, 240), sp = Math.min(mainH * 1.08, (avail - infoW - gap * 2) / 2.2);
    // The unit rides on the speed's baseline, so the speed can take the whole height.
    s += `<text ${attrs({ class: 'speed', x: pad - sp * 0.04, y: top + (mainH + sp * 0.72) / 2, 'font-size': sp })}><tspan data-bind="speed">--</tspan>` +
      `<tspan class="unit-lg" ${attrs({ 'font-size': clamp(sp * 0.16, 11, 28), dx: sp * 0.06 })}>km/h</tspan></text>`;
    s += uncal(gx - gap, top + mainH, clamp(sp * 0.07, 10, 18), 'end');
    if (infoW > 70) s += infoList(gx - gap - infoW, top, infoW, mainH);
    s += slotGrid(pad, slotsY, barW, slotsH, gap, { card: 'mini-card', r: Math.min(slotsH, 60) * 0.22 });
  } else {
    const sp = Math.min((W - 2 * pad) / 1.75, H * 0.24);
    s += text({ class: 'speed', x: W / 2, y: top + sp * 0.8, 'font-size': sp, 'text-anchor': 'middle', 'data-bind': 'speed' });
    const base = top + sp * 0.8, unitF = clamp(sp * 0.12, 11, 24);
    s += `<text ${attrs({ class: 'unit-lg', x: W / 2, y: base + unitF * 1.4, 'font-size': unitF, 'text-anchor': 'middle' })}>km/h<tspan class="val" ${attrs({ dx: unitF })}><tspan data-bind="rpm">--</tspan></tspan><tspan ${attrs({ dx: 4 })}>rpm</tspan></text>`;
    s += uncal(W / 2, base + unitF * 2.9, clamp(sp * 0.07, 10, 16));
    const rowY = base + unitF * 3.6, rowH = Math.min(H * 0.2, (W - 2 * pad) * 0.4);
    s += gearCard(pad, rowY, rowH * 0.9, rowH, 'mini-card', rowH * 0.16);
    s += infoList(pad + rowH * 0.9 + gap * 1.5, rowY, W - 2 * pad - rowH * 0.9 - gap * 1.5, rowH);
    const sy = rowY + rowH + gap;
    s += slotGrid(pad, sy, barW, H - pad - sy, gap, { card: 'mini-card', r: 14 });
  }
  return s;
}

// ---------------------------------------------------------------------------------------------------------------
// Race: shift lights across the top (green, amber, red, blue at the limit), boxed gear in the middle, data cells.
// ---------------------------------------------------------------------------------------------------------------
function leds(x, y, w, h, revMax) {
  const count = 15, step = w / count, r = Math.min(h * 0.42, step * 0.38);
  let s = `<g class="leds" data-leds data-from="4000" data-to="${revMax - 500}">`;
  for (let i = 0; i < count; i++) s += `<circle ${attrs({ class: `led ${i < 5 ? 'g' : i < 10 ? 'y' : i < 14 ? 'r' : 'b'}`, cx: x + step * (i + 0.5), cy: y + h / 2, r })}/>`;
  return `${s}</g>`;
}
function cell(x, y, w, h, label, body) {
  const lf = clamp(h * 0.16, 9, 18);
  return rect({ class: 'cell', x, y, width: w, height: h, rx: 4 }) + (label ? text({ class: 'cell-lbl', x: x + lf * 0.7, y: y + lf * 1.2, 'font-size': lf }, label) : '') + body;
}
const bigVal = (x, y, w, h, bind, chars, unit = '') => {
  const f = Math.max(14, Math.min(h * 0.62, (w * 0.9) / (chars * 0.62)));
  return `<text ${attrs({ class: 'val race-val', x: x + w - f * 0.25, y: y + h - h * 0.14, 'font-size': f, 'text-anchor': 'end' })}><tspan data-bind="${bind}">--</tspan>${unit ? `<tspan class="unit" ${attrs({ 'font-size': f * 0.4, dx: 4 })}>${unit}</tspan>` : ''}</text>`;
};
function aidsCell(x, y, w, h) {
  const items = [['MODE', 'rideMode', null], ['TC', 'traction', 'traction'], ['ABS', 'abs', 'abs'], ['QS', 'qs', 'qs']];
  // Four across when the cell is a long strip, label over value; otherwise two by two, label and value on one line.
  const strip = w / h > 4.5, cols = strip ? 4 : 2, rows = 4 / cols, cw = w / cols, ch = h / rows;
  const f = strip ? clamp(Math.min(ch * 0.34, cw / 5.5), 10, 30) : clamp(Math.min(ch * 0.62, cw / 4.6), 10, 30), m = f * 0.5;
  return rect({ class: 'cell', x, y, width: w, height: h, rx: 4 }) + items.map(([label, bind, alert], i) => {
    const ix = x + (i % cols) * cw + m, iy = y + Math.floor(i / cols) * ch, cls = `val${bind === 'rideMode' ? ' mode-name' : ''}`;
    const body = strip
      ? text({ class: 'cell-lbl', x: ix, y: iy + ch * 0.4, 'font-size': f * 0.62 }, label) + text({ class: cls, x: ix, y: iy + ch * 0.82, 'font-size': f, 'data-bind': bind })
      : text({ class: 'cell-lbl', x: ix, y: iy + ch / 2 + f * 0.3, 'font-size': f * 0.62 }, label === 'MODE' ? '' : label) +
        text({ class: cls, x: ix + cw - 2 * m, y: iy + ch / 2 + f * 0.36, 'font-size': f, 'text-anchor': 'end', 'data-bind': bind });
    return `<g${alert ? ` data-alert="${alert}"` : ''}>${body}</g>`;
  }).join('');
}
function race(W, H, { revMax }) {
  const wide = W / H >= 1.25, pad = Math.max(6, Math.min(W, H) * 0.03), gap = pad * 0.8;
  const ledH = clamp(H * 0.09, 14, 46);
  let s = leds(pad, pad, W - 2 * pad, ledH, revMax);
  const top = pad + ledH + gap;
  if (wide) {
    const slotsH = clamp(H * 0.25, 50, 150), slotsY = H - pad - slotsH, mainH = slotsY - gap - top;
    const gw = Math.min(mainH * 0.86, W * 0.26), gx = (W - gw) / 2, sideW = gx - gap - pad;
    s += cell(gx, top, gw, mainH, '', '') + text({ class: 'gear race-gear', x: gx + gw / 2, y: top + mainH * 0.8, 'font-size': Math.min(mainH * 0.9, gw * 1.1), 'text-anchor': 'middle', 'data-bind': 'gear' });
    const spH = mainH * 0.6;
    s += cell(pad, top, sideW, spH, 'KM/H', bigVal(pad, top, sideW, spH, 'speed', 3)) + uncal(pad + 8, top + spH - 6, clamp(spH * 0.08, 9, 14), 'start');
    s += cell(pad, top + spH + gap, sideW, mainH - spH - gap, 'RPM', bigVal(pad, top + spH + gap, sideW, mainH - spH - gap, 'rpm', 6));
    const rx = gx + gw + gap, ah = mainH * 0.5;
    s += aidsCell(rx, top, sideW, ah);
    const fw = (sideW - gap) / 2, fy = top + ah + gap, fh = mainH - ah - gap;
    s += cell(rx, fy, fw, fh, 'FUEL', bigVal(rx, fy, fw, fh, 'fuel', 4, 'L'));
    s += `<g data-alert="coolant">${cell(rx + fw + gap, fy, fw, fh, 'COOLANT', bigVal(rx + fw + gap, fy, fw, fh, 'coolant', 4, '°C'))}</g>`;
    s += slotGrid(pad, slotsY, W - 2 * pad, slotsH, gap, { card: 'cell', r: 4 });
  } else {
    const gs = Math.min(W * 0.46, H * 0.24);
    s += cell((W - gs) / 2, top, gs, gs, '', '') + text({ class: 'gear race-gear', x: W / 2, y: top + gs * 0.82, 'font-size': gs * 0.95, 'text-anchor': 'middle', 'data-bind': 'gear' });
    const ry = top + gs + gap, rh = Math.min(H * 0.13, W * 0.3), half = (W - 2 * pad - gap) / 2;
    s += cell(pad, ry, half, rh, 'KM/H', bigVal(pad, ry, half, rh, 'speed', 3));
    s += cell(pad + half + gap, ry, half, rh, 'RPM', bigVal(pad + half + gap, ry, half, rh, 'rpm', 6));
    const ay = ry + rh + gap, ah = Math.min(H * 0.1, 90);
    s += aidsCell(pad, ay, W - 2 * pad, ah);
    const sy = ay + ah + gap;
    s += slotGrid(pad, sy, W - 2 * pad, H - pad - sy, gap, { card: 'cell', r: 4 });
  }
  return s;
}

const DRAW = { dial, minimal, race };
export function drawDesign(id, W, H, { revMax = 12000, revWarn = 9000 } = {}) {
  return DRAW[id] ? DRAW[id](W, H, { revMax, revWarn }) : '';
}

// Small sketches for the design picker (96 x 54).
export const DESIGN_THUMBS = {
  street: '<path d="M6 46 L20 24 Q25 16 34 16 L90 12" class="t-line"/><text x="50" y="44" class="t-big t-it">88</text><rect x="74" y="24" width="14" height="20" rx="2" class="t-box"/>',
  rain: '<g class="t-bars">' + Array.from({ length: 22 }, (_, i) => `<rect x="${6 + i * 3.8}" y="8" width="1.4" height="9"/>`).join('') + '</g><circle cx="20" cy="36" r="10" class="t-line"/><text x="58" y="45" class="t-big t-thin">88</text>',
  offroad: '<g class="t-bars">' + Array.from({ length: 10 }, (_, i) => `<rect x="${26 + i * 6.6}" y="7" width="5" height="8" rx="1"/>`).join('') + '</g><rect x="6" y="7" width="16" height="8" rx="2" class="t-box"/><text x="38" y="45" class="t-big">88</text><rect x="66" y="22" width="22" height="26" rx="3" class="t-box"/>',
  dial: '<circle cx="26" cy="27" r="21" class="t-line"/><path d="M26 27 L38 13" class="t-needle"/><rect x="54" y="7" width="16" height="20" rx="2" class="t-box"/><rect x="54" y="31" width="16" height="9" rx="2" class="t-box"/><rect x="73" y="31" width="16" height="9" rx="2" class="t-box"/><rect x="54" y="42" width="16" height="9" rx="2" class="t-box"/><rect x="73" y="42" width="16" height="9" rx="2" class="t-box"/>',
  minimal: '<rect x="6" y="5" width="84" height="4" rx="2" class="t-box"/><rect x="6" y="5" width="50" height="4" rx="2" class="t-fill"/><text x="6" y="34" class="t-big t-thin">88</text><rect x="70" y="14" width="20" height="20" rx="5" class="t-box"/><rect x="6" y="40" width="26" height="11" rx="4" class="t-box"/><rect x="35" y="40" width="26" height="11" rx="4" class="t-box"/><rect x="64" y="40" width="26" height="11" rx="4" class="t-box"/>',
  race: Array.from({ length: 10 }, (_, i) => `<circle cx="${10 + i * 8.4}" cy="7" r="2.8" class="t-led t-led${i < 4 ? 'g' : i < 7 ? 'y' : 'r'}"/>`).join('') + '<rect x="6" y="14" width="26" height="22" rx="2" class="t-box"/><rect x="36" y="14" width="24" height="22" rx="2" class="t-box"/><text x="48" y="32" class="t-big" text-anchor="middle" font-size="18">3</text><rect x="64" y="14" width="26" height="22" rx="2" class="t-box"/><rect x="6" y="40" width="84" height="10" rx="2" class="t-box"/>'
};
