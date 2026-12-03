import test from 'node:test';
import assert from 'node:assert/strict';
import { DESIGNS, DESIGN_DEFAULT, DESIGN_THUMBS, SLOTS, drawDesign } from '../web/designs.mjs';

// Phone sizes, lying down and standing up, plus a laptop and a tablet: the stage sizes the drawn designs get.
const SIZES = [[560, 290], [880, 350], [760, 300], [1800, 830], [350, 600], [350, 720], [740, 900]];
const drawn = DESIGNS.filter(d => d.drawn).map(d => d.id);

const boxes = svg => [...svg.matchAll(/<rect ([^>]*)\/>/g)].map(([, a]) => Object.fromEntries(
  [...a.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v])));

test('every ride mode has a default design that exists, and every design has a thumbnail', () => {
  for (const id of Object.values(DESIGN_DEFAULT)) assert.ok(DESIGNS.some(d => d.id === id), id);
  for (const d of DESIGNS) assert.ok(DESIGN_THUMBS[d.id], `thumbnail for ${d.id}`);
  assert.equal(new Set(DESIGNS.map(d => d.id)).size, DESIGNS.length);
});

for (const id of drawn) {
  test(`${id}: draws the essentials and ${SLOTS} value boxes inside the stage at every size`, () => {
    for (const [W, H] of SIZES) {
      const svg = drawDesign(id, W, H, { revMax: 12000, revWarn: 9000 });
      const at = `${id} ${W}x${H}`;
      assert.doesNotMatch(svg, /NaN|undefined|Infinity/, at);
      for (const bind of ['speed', 'gear', 'traction', 'abs']) assert.match(svg, new RegExp(`data-bind="${bind}"`), `${at}: ${bind}`);
      assert.match(svg, /data-meter="rpm"|data-needle|data-leds/, `${at}: a rev counter`);
      assert.equal((svg.match(/data-slot="/g) ?? []).length, SLOTS, at);
      for (const r of boxes(svg)) {
        const [x, y, w, h] = ['x', 'y', 'width', 'height'].map(k => Number(r[k]));
        if (!Number.isFinite(x + y + w + h)) continue;
        assert.ok(w >= 0 && h >= 0, `${at}: negative box ${JSON.stringify(r)}`);
        assert.ok(x >= -0.5 && y >= -0.5 && x + w <= W + 0.5 && y + h <= H + 0.5, `${at}: box outside the stage ${JSON.stringify(r)}`);
      }
      // Value boxes big enough to read: at least 40 px tall and 70 px wide.
      for (const [, w, x, y, bw, bh] of svg.matchAll(/data-slot="\d" data-w="([\d.]+)">(?:<rect [^>]*x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)")/g))
        assert.ok(Number(bh) >= 40 && Number(bw) >= 70 && Number(w) > 0, `${at}: slot ${bw}x${bh} at ${x},${y}`);
    }
  });
}

test('an unknown design draws nothing (the fixed drawings live in index.html)', () => {
  assert.equal(drawDesign('street', 800, 400), '');
  assert.equal(drawDesign('nope', 800, 400), '');
});
