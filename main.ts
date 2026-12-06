// The World Today — a one-page newspaper for Sunday 6 December 2026.
// Runs with nothing but Node's standard library: the vector type is filled
// by the scanline rasteriser below, the scenes are drawn with the same
// primitives, and the page is written as a PNG by the encoder at the bottom.
import fs from 'node:fs';
import zlib from 'node:zlib';

type RGB = [number, number, number];

const W = 1024;
const H = 1024;

const PAPER: RGB = [246, 240, 228];
const PAPER_D = [237, 229, 213];
const INK: RGB = [26, 23, 20];
const SOFT: RGB = [92, 83, 73];
const RULE: RGB = [58, 52, 45];
const RED: RGB = [161, 41, 32];
const RED_PALE = [206, 139, 122];

// ---------------------------------------------------------------------------
// canvas

class Page {
  px: Uint8ClampedArray;
  constructor() {
    this.px = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      this.px[i * 4] = PAPER[0];
      this.px[i * 4 + 1] = PAPER[1];
      this.px[i * 4 + 2] = PAPER[2];
      this.px[i * 4 + 3] = 255;
    }
  }
  blend(x: number, y: number, c: RGB, a: number) {
    x = Math.round(x); y = Math.round(y);
    if (a <= 0 || x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    const p = this.px;
    const ia = 1 - a;
    p[i] = c[0] * a + p[i] * ia;
    p[i + 1] = c[1] * a + p[i + 1] * ia;
    p[i + 2] = c[2] * a + p[i + 2] * ia;
    p[i + 3] = 255;
  }
  fill(x: number, y: number, w: number, h: number, c: RGB, a = 1) {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(W, Math.ceil(x + w));
    const y1 = Math.min(H, Math.ceil(y + h));
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) this.blend(xx, yy, c, a);
  }
  hline(x: number, y: number, w: number, t: number, c: RGB, a = 1) {
    this.fill(x, y, w, t, c, a);
  }
}

// ---------------------------------------------------------------------------
// vector type, baked at build time from system outlines

type Glyph = { cp: number; adv: number; contours: number[][][] };
type Face = { name: string; glyphs: Glyph[]; byCp: Map<number, Glyph> };

function loadFonts(): Map<string, Face> {
  const raw = JSON.parse(fs.readFileSync(new URL('./font.json', import.meta.url), 'utf8'));
  const buf = Buffer.from(raw.data, 'base64');
  let o = 0;
  const magic = buf.toString('ascii', 0, 4);
  if (magic !== 'FNT1') throw new Error('bad font blob');
  o = 4;
  const upem = buf.readUInt16LE(o); o += 2;
  const nFaces = buf.readUInt8(o); o += 1;
  const faces = new Map<string, Face>();
  for (let f = 0; f < nFaces; f++) {
    const nl = buf.readUInt8(o); o += 1;
    const name = buf.toString('ascii', o, o + nl); o += nl;
    const n = buf.readUInt16LE(o); o += 2;
    const glyphs: Glyph[] = [];
    const byCp = new Map<number, Glyph>();
    for (let i = 0; i < n; i++) {
      const cp = buf.readUInt16LE(o); o += 2;
      const adv = buf.readInt16LE(o); o += 2;
      const nc = buf.readUInt8(o); o += 1;
      const contours: number[][][] = [];
      for (let c = 0; c < nc; c++) {
        const np = buf.readUInt16LE(o); o += 2;
        const pts: number[][] = [];
        for (let p = 0; p < np; p++) {
          const x = buf.readInt16LE(o); o += 2;
          const y = buf.readInt16LE(o); o += 2;
          pts.push([x, y]);
        }
        contours.push(pts);
      }
      const g = { cp, adv, contours };
      glyphs.push(g);
      byCp.set(cp, g);
    }
    faces.set(name, { name, glyphs, byCp });
  }
  (faces as any).upem = upem;
  return faces;
}

const FONTS = loadFonts();
const UPEM = (FONTS as any).upem as number;

type Mask = { w: number; h: number; ox: number; oy: number; a: Uint8Array };

const maskCache = new Map<string, Mask>();

function rasterGlyph(g: Glyph, scale: number): Mask {
  // outlines in em units, y up; device space has y down from the baseline
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  const cs: number[][][] = [];
  for (const c of g.contours) {
    const dc: number[][] = [];
    for (const p of c) {
      const x = p[0] * scale / UPEM;
      const y = -p[1] * scale / UPEM;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      dc.push([x, y]);
    }
    cs.push(dc);
  }
  if (!cs.length) return { w: 0, h: 0, ox: 0, oy: 0, a: new Uint8Array(0) };
  const ox = Math.floor(minX) - 1;
  const oy = Math.floor(minY) - 1;
  const w = Math.ceil(maxX) + 1 - ox;
  const h = Math.ceil(maxY) + 1 - oy;
  const cov = new Float32Array(w * h);
  const SS = 4;
  for (let sy = 0; sy < h * SS; sy++) {
    const yy = oy + (sy + 0.5) / SS;
    const xs: number[][] = [];
    for (const c of cs) {
      for (let i = 0; i < c.length; i++) {
        const a = c[i], b = c[(i + 1) % c.length];
        if ((a[1] <= yy && b[1] > yy) || (b[1] <= yy && a[1] > yy)) {
          const x = a[0] + (yy - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
          xs.push([x, b[1] > a[1] ? 1 : -1]);
        }
      }
    }
    if (!xs.length) continue;
    xs.sort((p, q) => p[0] - q[0]);
    let wind = 0;
    let start = 0;
    const row = sy >> 2;
    for (const [x, d] of xs) {
      const before = wind;
      wind += d;
      if (before === 0 && wind !== 0) start = x;
      else if (before !== 0 && wind === 0 && x > start) {
        let ia = Math.floor(start) - ox;
        let ib = Math.floor(x) - ox;
        if (ia < 0) ia = 0;
        if (ib >= w) ib = w - 1;
        if (ia === ib) cov[row * w + ia] += (x - start) / SS;
        else {
          cov[row * w + ia] += (ia + 1 - start) / SS;
          for (let k = ia + 1; k < ib; k++) cov[row * w + k] += 1 / SS;
          if (ib >= 0) cov[row * w + ib] += (x - ib) / SS;
        }
      }
    }
  }
  const a = new Uint8Array(w * h);
  for (let i = 0; i < a.length; i++) {
    let v = cov[i];
    if (v > 1) v = 1;
    a[i] = Math.round(v * 255);
  }
  return { w, h, ox, oy, a };
}

function maskFor(face: string, size: number, cp: number): Mask {
  const key = face + '|' + Math.round(size * 8) + '|' + cp;
  let m = maskCache.get(key);
  if (m) return m;
  const f = FONTS.get(face);
  const g = f && f.byCp.get(cp);
  if (!g) {
    m = { w: 0, h: 0, ox: 0, oy: 0, a: new Uint8Array(0) };
  } else {
    m = rasterGlyph(g, size);
  }
  maskCache.set(key, m);
  return m;
}

function glyphAdvance(face: string, size: number, cp: number): number {
  const f = FONTS.get(face);
  if (!f) return size * 0.5;
  const g = f.byCp.get(cp);
  return g ? g.adv * size / UPEM : size * 0.25;
}

type TextOpts = {
  face?: string;
  size?: number;
  color?: RGB;
  alpha?: number;
  tracking?: number;
  align?: 'left' | 'center' | 'right';
};

function textWidth(s: string, face: string, size: number, tracking = 0): number {
  let w = 0;
  for (const ch of s) w += glyphAdvance(face, size, ch.codePointAt(0)!) + tracking;
  return w;
}

function drawText(p: Page, s: string, x: number, baseline: number, o: TextOpts = {}) {
  const face = o.face || 'serif';
  const size = o.size || 14;
  const color = o.color || INK;
  const alpha = o.alpha == null ? 1 : o.alpha;
  const tracking = o.tracking || 0;
  let cx = x;
  if (o.align === 'center') cx = x - textWidth(s, face, size, tracking) / 2;
  else if (o.align === 'right') cx = x - textWidth(s, face, size, tracking);
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    const m = maskFor(face, size, cp);
    if (m.w) {
      const top = baseline + m.oy;
      const left = cx + m.ox;
      for (let y = 0; y < m.h; y++) {
        const py = top + y;
        if (py < 0 || py >= H) continue;
        for (let k = 0; k < m.w; k++) {
          const a = m.a[y * m.w + k];
          if (a) p.blend(left + k, py, color, (a / 255) * alpha);
        }
      }
    }
    cx += glyphAdvance(face, size, cp) + tracking;
  }
  return cx;
}

function wrapText(s: string, face: string, size: number, maxW: number, tracking = 0): string[] {
  const words = s.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const cand = cur ? cur + ' ' + w : w;
    if (textWidth(cand, face, size, tracking) > maxW && cur) {
      lines.push(cur);
      cur = w;
    } else cur = cand;
  }
  if (cur) lines.push(cur);
  return lines;
}

function paragraph(p: Page, s: string, x: number, y: number, maxW: number, lh: number, o: TextOpts = {}) {
  const face = o.face || 'serif';
  const size = o.size || 13;
  const lines = wrapText(s, face, size, maxW, o.tracking || 0);
  let yy = y;
  for (const line of lines) {
    drawText(p, line, x, yy, o);
    yy += lh;
  }
  return yy;
}

// justified paragraph for body copy
function justify(p: Page, s: string, x: number, y: number, maxW: number, lh: number, o: TextOpts = {}) {
  const face = o.face || 'serif';
  const size = o.size || 13;
  const lines = wrapText(s, face, size, maxW, o.tracking || 0);
  let yy = y;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1) {
      drawText(p, line, x, yy, o);
    } else {
      const words = line.split(' ');
      const wAll = words.reduce((a, w) => a + textWidth(w, face, size, 0), 0);
      const gap = words.length > 1 ? (maxW - wAll) / (words.length - 1) : 0;
      let cx = x;
      for (const w of words) {
        drawText(p, w, cx, yy, o);
        cx += textWidth(w, face, size, 0) + gap;
      }
    }
    yy += lh;
  }
  return yy;
}

// ---------------------------------------------------------------------------
// drawing primitives for the scenes

function fillPoly(p: Page, pts: number[][], c: RGB, alpha = 1) {
  if (pts.length < 3) return;
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const ox = Math.floor(minX), oy = Math.floor(minY);
  const w = Math.ceil(maxX) - ox + 1, h = Math.ceil(maxY) - oy + 1;
  if (w <= 0 || h <= 0 || w > W * 2 || h > H * 2) return;
  const cov = new Float32Array(w * h);
  const SS = 4;
  for (let sy = 0; sy < h * SS; sy++) {
    const yy = oy + (sy + 0.5) / SS;
    const xs: number[][] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      if ((a[1] <= yy && b[1] > yy) || (b[1] <= yy && a[1] > yy)) {
        xs.push([a[0] + (yy - a[1]) * (b[0] - a[0]) / (b[1] - a[1]), b[1] > a[1] ? 1 : -1]);
      }
    }
    if (!xs.length) continue;
    xs.sort((u, v) => u[0] - v[0]);
    let wind = 0, start = 0;
    const row = sy >> 2;
    for (const [x, d] of xs) {
      const before = wind;
      wind += d;
      if (before === 0 && wind !== 0) start = x;
      else if (before !== 0 && wind === 0 && x > start) {
        let ia = Math.floor(start) - ox, ib = Math.floor(x) - ox;
        if (ia < 0) ia = 0;
        if (ib >= w) ib = w - 1;
        if (ia === ib) cov[row * w + ia] += (x - start) / SS;
        else {
          cov[row * w + ia] += (ia + 1 - start) / SS;
          for (let k = ia + 1; k < ib; k++) cov[row * w + k] += 1 / SS;
          if (ib >= 0) cov[row * w + ib] += (x - ib) / SS;
        }
      }
    }
  }
  const rect = { x: ox, y: oy, w, h };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = Math.min(1, cov[y * w + x]);
    if (v > 0.003) p.blend(rect.x + x, rect.y + y, c, v * alpha);
  }
}

function strokePoly(p: Page, pts: number[][], width: number, c: RGB, alpha = 1, close = false) {
  const n = pts.length;
  const segs = close ? n : n - 1;
  const hw = width / 2;
  for (let i = 0; i < segs; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len * hw, ny = dx / len * hw;
    fillPoly(p, [[a[0] + nx, a[1] + ny], [b[0] + nx, b[1] + ny], [b[0] - nx, b[1] - ny], [a[0] - nx, a[1] - ny]], c, alpha);
  }
  for (const q of pts) circle(p, q[0], q[1], hw, c, alpha);
}

function circle(p: Page, cx: number, cy: number, r: number, c: RGB, alpha = 1) {
  if (r <= 0) return;
  const x0 = Math.max(0, Math.floor(cx - r - 1)), x1 = Math.min(W - 1, Math.ceil(cx + r + 1));
  const y0 = Math.max(0, Math.floor(cy - r - 1)), y1 = Math.min(H - 1, Math.ceil(cy + r + 1));
  const SS = 4;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let hit = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const dx = x + (sx + 0.5) / SS - cx, dy = y + (sy + 0.5) / SS - cy;
        if (dx * dx + dy * dy <= r * r) hit++;
      }
      if (hit) p.blend(x, y, c, (hit / (SS * SS)) * alpha);
    }
  }
}

function halftone(p: Page, x: number, y: number, w: number, h: number, c: RGB, density: (u: number, v: number) => number, step = 6, alpha = 1) {
  const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(W, Math.ceil(x + w)), y1 = Math.min(H, Math.ceil(y + h));
  for (let yy = y0; yy < y1; yy += step) {
    for (let xx = x0; xx < x1; xx += step) {
      const u = (xx - x) / w, v = (yy - y) / h;
      let d = density(u, v);
      if (d <= 0.02) continue;
      if (d > 1) d = 1;
      const r = step * 0.55 * Math.sqrt(d);
      const ox = (Math.floor((yy - y) / step) % 2) * step * 0.5;
      circle(p, xx + ox, yy, r, c, alpha);
    }
  }
}

function textureBand(p: Page, x: number, y: number, w: number, h: number, c: RGB) {
  // dense cross-hatched band that reads as a printed tone
  p.fill(x, y, w, h, c, 0.12);
  for (let i = 0; i < 40; i++) {
    const xx = x + (i * 7) % w;
    p.fill(xx, y, 1, h, c, 0.10);
  }
}

// ---------------------------------------------------------------------------
// the stories

type Story = {
  kicker: string;
  headline: string;
  body: string;
  source: string;
  scene: string;
};

const LEAD: Story = {
  kicker: 'The big story · The Gulf',
  headline: 'Five tankers ablaze in Hormuz as US probes F-16 loss',
  body:
    'Five oil tankers were on fire in the Strait of Hormuz on Saturday night, Iran\'s Revolutionary Guard said, accusing the vessels of carrying crude on unauthorised routes. ' +
    'The US military is investigating whether an F-16 that went down near the strait was hit by friendly fire; its pilot was rescued and is "in great shape", President Donald Trump said.',
  source: 'BBC · Al Jazeera · Reuters — 6 December 2026',
  scene: 'hormuz',
};

const STORIES: Story[] = [
  {
    kicker: 'South Asia',
    headline: 'Pakistan says it has killed all mine attackers',
    body:
      'Eight died, three of them foreign, when militants stormed the Reko Diq copper and gold project; troops killed the attackers and freed hostages.',
    source: 'BBC · AP — 6 Dec 2026',
    scene: 'mine',
  },
  {
    kicker: 'Europe',
    headline: 'Floods sweep cars through Azores streets',
    body:
      'Torrential rain battered Sao Miguel in Portugal\'s Azores, sending floodwater and cars through the streets of the island\'s towns.',
    source: 'Al Jazeera · Reuters — 6 Dec 2026',
    scene: 'flood',
  },
  {
    kicker: 'Americas',
    headline: 'US military executes Fort Hood attacker',
    body:
      'Nidal Hasan, who killed 13 people at Fort Hood in 2009, was put to death by firing squad, the US military\'s first execution since 1961.',
    source: 'BBC · AP — 6 Dec 2026',
    scene: 'justice',
  },
  {
    kicker: 'Africa',
    headline: 'Gambia counts votes as Barrow seeks third term',
    body:
      'Polling closed peacefully after a campaign dominated by economic hardship; results from Saturday\'s presidential vote are expected on Sunday.',
    source: 'Al Jazeera · Reuters — 6 Dec 2026',
    scene: 'ballot',
  },
  {
    kicker: 'Asia',
    headline: 'Tunnel fire kills 26 in southern China',
    body:
      'A lorry caught fire inside a highway tunnel in a southern province, killing 26 people, state media said, as rescuers worked through the night.',
    source: 'BBC · Xinhua — 6 Dec 2026',
    scene: 'tunnel',
  },
  {
    kicker: 'Business & tech',
    headline: 'Huang told Congress "I do not recall" 138 times',
    body:
      'Transcripts of nearly 12 hours of closed-door testimony show the Nvidia chief used those words 138 times, and "I do not know" 122 times.',
    source: 'BBC · Reuters — 6 Dec 2026',
    scene: 'chip',
  },
];

// ---------------------------------------------------------------------------
// scenes

function clipBox(p: Page, x: number, y: number, w: number, h: number, draw: () => void) {
  const before = p.px.slice();
  draw();
  // restore anything outside the box (keeps illustrations inside their frame)
  for (let yy = 0; yy < H; yy++) {
    if (yy >= y && yy < y + h) continue;
    p.px.set(before.subarray(yy * W * 4, (yy + 1) * W * 4), yy * W * 4);
  }
  for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++) {
    for (let xx = 0; xx < W; xx++) {
      if (xx >= x && xx < x + w) continue;
      const i = (yy * W + xx) * 4;
      p.px[i] = before[i]; p.px[i + 1] = before[i + 1]; p.px[i + 2] = before[i + 2];
    }
  }
}

function scene(p: Page, name: string, x: number, y: number, w: number, h: number) {
  clipBox(p, x, y, w, h, () => {
    p.fill(x, y, w, h, [233, 224, 209]);
    if (name === 'hormuz') hormuz(p, x, y, w, h);
    else if (name === 'mine') mine(p, x, y, w, h);
    else if (name === 'ballot') ballot(p, x, y, w, h);
    else if (name === 'tunnel') tunnel(p, x, y, w, h);
    else if (name === 'flood') flood(p, x, y, w, h);
    else if (name === 'justice') justice(p, x, y, w, h);
    else if (name === 'chip') chip(p, x, y, w, h);
  });
  p.fill(x, y, w, h, INK, 0.0);
  // frame
  p.fill(x, y, w, 1, RULE, 0.55);
  p.fill(x, y + h - 1, w, 1, RULE, 0.55);
}

function figure(p: Page, cx: number, base: number, height: number, c: RGB, arm = false) {
  const headR = height * 0.16;
  circle(p, cx, base - height + headR, headR, c, 0.96);
  fillPoly(p, [
    [cx - headR * 1.7, base],
    [cx - headR * 1.35, base - height * 0.66],
    [cx + headR * 1.35, base - height * 0.66],
    [cx + headR * 1.7, base],
  ], c, 0.96);
  if (arm) {
    const sx = cx + headR * 1.2, sy = base - height * 0.62;
    const ex = cx + headR * 3.4, ey = base - height * 0.98;
    strokePoly(p, [[sx, sy], [ex, ey]], headR * 0.7, c, 0.96);
    circle(p, ex, ey, headR * 0.45, c, 0.96);
  }
}

function hormuz(p: Page, x: number, y: number, w: number, h: number) {
  const hor = y + h * 0.66;
  p.fill(x, y, w, h, [247, 240, 226], 1);
  halftone(p, x, y, w, hor - y, [190, 96, 70], (u, v) => 0.24 * (1 - v) * (0.5 + 0.5 * Math.exp(-Math.pow((u - 0.5) * 2.0, 2))), 6, 0.6);
  circle(p, x + w * 0.86, y + h * 0.14, h * 0.06, RED, 0.9);
  p.fill(x, hor, w, 2, [30, 26, 22], 0.9);
  for (let i = 0; i < 7; i++) {
    const ly = hor + h * (0.07 + i * 0.05);
    p.fill(x + w * (0.02 + (i % 2) * 0.10), ly, w * (0.34 + (i % 3) * 0.16), 1, [30, 26, 22], 0.5 - i * 0.04);
    p.fill(x + w * (0.56 - (i % 2) * 0.06), ly + 1, w * (0.24 + (i % 2) * 0.12), 1, [30, 26, 22], 0.4 - i * 0.03);
  }
  // burning tankers
  const tank = (tx: number, ty: number, tw: number, scale: number) => {
    fillPoly(p, [[tx, ty], [tx + tw, ty], [tx + tw * 0.93, ty + h * 0.10], [tx + tw * 0.07, ty + h * 0.10]], [26, 23, 20], 0.97);
    p.fill(tx + tw * 0.72, ty - h * 0.10, tw * 0.20, h * 0.10, [26, 23, 20], 0.97);
    p.fill(tx + tw * 0.78, ty - h * 0.20, tw * 0.03, h * 0.10, [26, 23, 20], 0.97);
    p.fill(tx + tw * 0.05, ty - h * 0.03, tw * 0.55, h * 0.03, [26, 23, 20], 0.97);
    for (let i = 0; i < 3; i++) {
      const fx = tx + tw * (0.20 + i * 0.16);
      fillPoly(p, [[fx - 7 * scale, ty], [fx - 2 * scale, ty - h * 0.14], [fx + 3 * scale, ty - h * 0.06], [fx + 8 * scale, ty]], RED, 0.95);
      fillPoly(p, [[fx - 3 * scale, ty], [fx, ty - h * 0.09], [fx + 3 * scale, ty]], [244, 202, 148], 0.9);
    }
    // smoke
    for (let i = 0; i < 9; i++) {
      circle(p, tx + tw * (0.22 + i * 0.03) + Math.sin(i) * w * 0.02, ty - h * 0.06 - i * h * 0.045, h * 0.035 + i * 2.2, [62, 56, 48], 0.26);
    }
  };
  tank(x + w * 0.03, hor + h * 0.20, w * 0.33, 1);
  tank(x + w * 0.55, hor + h * 0.12, w * 0.24, 0.7);
  // the F-16 and its trail
  const jx = x + w * 0.52, jy = y + h * 0.30, S = w * 0.115;
  fillPoly(p, [[jx, jy - S * 0.14], [jx + S * 1.05, jy + S * 0.10], [jx + S * 0.10, jy + S * 0.10], [jx, jy + S * 0.02]], [20, 18, 16], 0.97);
  fillPoly(p, [[jx, jy - S * 0.14], [jx - S * 0.95, jy + S * 0.14], [jx - S * 0.10, jy + S * 0.08]], [20, 18, 16], 0.97);
  fillPoly(p, [[jx + S * 0.01, jy + S * 0.04], [jx + S * 0.15, jy + S * 0.36], [jx, jy + S * 0.34]], [20, 18, 16], 0.97);
  for (let i = 0; i < 14; i++) {
    const t = i / 14;
    p.fill(jx + S * 0.7 + t * w * 0.30, jy + S * 0.14 + t * h * 0.03, w * 0.02, 2, [110, 99, 85], 0.4 - t * 0.28);
  }
  circle(p, jx, jy, S * 0.09, [247, 240, 226], 0.9);
}

function mine(p: Page, x: number, y: number, w: number, h: number) {
  p.fill(x, y, w, h, [247, 240, 226], 1);
  halftone(p, x, y, w, h * 0.55, [120, 96, 74], (u, v) => 0.18 * (1 - v), 7, 0.7);
  circle(p, x + w * 0.20, y + h * 0.24, h * 0.085, RED, 0.92);
  // ridges
  fillPoly(p, [[x, y + h * 0.66], [x + w * 0.16, y + h * 0.40], [x + w * 0.30, y + h * 0.58], [x + w * 0.46, y + h * 0.34], [x + w * 0.66, y + h * 0.66]], [120, 106, 88], 0.55);
  // ground
  p.fill(x, y + h * 0.66, w, h * 0.34, [58, 49, 40], 0.14);
  p.fill(x, y + h * 0.66, w, 2, [58, 49, 40], 0.55);
  // headframe
  const cx = x + w * 0.70, top = y + h * 0.10, bot = y + h * 0.88, half = w * 0.13;
  strokePoly(p, [[cx - half, bot], [cx - half * 0.28, top], [cx + half * 0.28, top], [cx + half, bot]], 2.6, [22, 20, 18], 0.98);
  strokePoly(p, [[cx - half * 0.80, y + h * 0.38], [cx + half * 0.80, y + h * 0.38]], 2, [22, 20, 18], 0.95);
  strokePoly(p, [[cx - half * 0.80, y + h * 0.38], [cx + half * 0.80, y + h * 0.72]], 1.4, [22, 20, 18], 0.8);
  strokePoly(p, [[cx + half * 0.80, y + h * 0.38], [cx - half * 0.80, y + h * 0.72]], 1.4, [22, 20, 18], 0.8);
  circle(p, cx, top, w * 0.030, [22, 20, 18], 0.98);
  circle(p, cx, top, w * 0.012, RED, 0.95);
  // haul truck
  p.fill(x + w * 0.10, y + h * 0.80, w * 0.20, h * 0.08, [26, 23, 20], 0.96);
  p.fill(x + w * 0.26, y + h * 0.76, w * 0.075, h * 0.07, [26, 23, 20], 0.96);
  p.fill(x + w * 0.115, y + h * 0.755, w * 0.14, h * 0.035, [26, 23, 20], 0.9);
  circle(p, x + w * 0.145, y + h * 0.895, h * 0.028, [26, 23, 20], 0.96);
  circle(p, x + w * 0.245, y + h * 0.895, h * 0.028, [26, 23, 20], 0.96);
  // fence
  for (let i = 0; i < 30; i++) p.fill(x + i * (w / 30), y + h * 0.96, 1, h * 0.03, [40, 34, 28], 0.55);
  p.fill(x, y + h * 0.965, w, 1, [40, 34, 28], 0.55);
}

function flood(p: Page, x: number, y: number, w: number, h: number) {
  p.fill(x, y, w, h, [247, 240, 226], 1);
  halftone(p, x, y, w, h * 0.45, [190, 110, 78], (u, v) => 0.22 * (1 - v), 7, 0.55);
  // houses on the ridge
  for (let i = 0; i < 3; i++) {
    const hx = x + w * (0.04 + i * 0.20), hw = w * 0.13, hh = h * (0.18 + (i % 2) * 0.05);
    const base = y + h * 0.44;
    p.fill(hx, base - hh, hw, hh, [247, 240, 226], 1);
    p.fill(hx, base - hh, hw, 1.5, [30, 27, 23], 0.85);
    p.fill(hx, base - hh, 1.5, hh, [30, 27, 23], 0.85);
    p.fill(hx + hw - 1.5, base - hh, 1.5, hh, [30, 27, 23], 0.85);
    fillPoly(p, [[hx - 1, base - hh], [hx + hw / 2, base - hh - h * 0.06], [hx + hw + 1, base - hh]], RED, 0.92);
    p.fill(hx + hw * 0.34, base - hh * 0.55, hw * 0.22, hh * 0.22, [30, 27, 23], 0.6);
  }
  p.fill(x, y + h * 0.44, w, 1.5, [30, 27, 23], 0.75);
  // water: printed with wave lines, not a slab
  for (let i = 0; i < 8; i++) {
    const ly = y + h * (0.50 + i * 0.055);
    p.fill(x + w * (0.03 + (i % 2) * 0.08), ly, w * (0.42 + (i % 3) * 0.14), 1, [40, 52, 58], 0.55);
    p.fill(x + w * (0.58 - (i % 2) * 0.05), ly + 1, w * (0.24 + (i % 2) * 0.10), 1, [40, 52, 58], 0.45);
  }
  // a car being swept along, tilted
  const cx = x + w * 0.56, cy = y + h * 0.70;
  fillPoly(p, [[cx, cy], [cx + w * 0.24, cy - h * 0.03], [cx + w * 0.24, cy + h * 0.065], [cx, cy + h * 0.075]], [22, 20, 18], 0.97);
  fillPoly(p, [[cx + w * 0.06, cy - h * 0.01], [cx + w * 0.11, cy - h * 0.07], [cx + w * 0.18, cy - h * 0.07], [cx + w * 0.21, cy - h * 0.02]], [22, 20, 18], 0.97);
  circle(p, cx + w * 0.05, cy + h * 0.085, h * 0.030, [22, 20, 18], 0.97);
  circle(p, cx + w * 0.19, cy + h * 0.085, h * 0.030, [22, 20, 18], 0.97);
  for (let i = 0; i < 4; i++) p.fill(cx - w * 0.06 + i * w * 0.05, cy + h * 0.11, w * 0.14, 1, [247, 240, 226], 0.7);
}

function justice(p: Page, x: number, y: number, w: number, h: number) {
  p.fill(x, y, w, h, [247, 240, 226], 1);
  halftone(p, x, y, w, h * 0.42, [120, 100, 82], (u, v) => 0.15 * (1 - v), 7, 0.5);
  // cell bars, left
  for (let i = 0; i < 4; i++) p.fill(x + w * (0.05 + i * 0.06), y + h * 0.16, 2, h * 0.50, [30, 27, 23], 0.9);
  p.fill(x + w * 0.04, y + h * 0.16, w * 0.22, 2, [30, 27, 23], 0.9);
  p.fill(x + w * 0.04, y + h * 0.66, w * 0.22, 2, [30, 27, 23], 0.9);
  // scales, right
  const cx = x + w * 0.68, top = y + h * 0.20, base = y + h * 0.80;
  p.fill(cx - 2, top, 4, base - top, [22, 20, 18], 0.97);
  p.fill(cx - w * 0.15, base - 3, w * 0.30, 3, [22, 20, 18], 0.97);
  p.fill(cx - w * 0.17, top, w * 0.34, 3.5, [22, 20, 18], 0.97);
  circle(p, cx, top, w * 0.022, RED, 0.9);
  for (const side of [-1, 1]) {
    const px = cx + side * w * 0.17, py = top + 2;
    strokePoly(p, [[px, py], [px - w * 0.065, py + h * 0.15], [px + w * 0.065, py + h * 0.15]], 1.2, [22, 20, 18], 0.85, true);
    fillPoly(p, [[px - w * 0.075, py + h * 0.15], [px + w * 0.075, py + h * 0.15], [px + w * 0.045, py + h * 0.22], [px - w * 0.045, py + h * 0.22]], [22, 20, 18], 0.9);
  }
  p.fill(x + w * 0.05, y + h * 0.88, w * 0.55, 2, [30, 27, 23], 0.5);
}

function ballot(p: Page, x: number, y: number, w: number, h: number) {
  p.fill(x, y, w, h, [246, 238, 224], 1);
  halftone(p, x, y, w, h * 0.34, [180, 92, 66], (u, v) => 0.24 * (1 - v), 7, 0.6);
  p.fill(x, y + h * 0.34, w, h * 0.03, RED, 0.75);
  // queue
  const bases = [0.86, 0.86, 0.86, 0.86];
  const hs = [0.32, 0.27, 0.36, 0.30];
  const xs = [0.07, 0.17, 0.28, 0.39];
  for (let i = 0; i < 4; i++) figure(p, x + w * xs[i], y + h * bases[i], h * hs[i], [38, 34, 30], i === 2);
  p.fill(x, y + h * 0.86, w * 0.56, 2, [32, 28, 25], 0.6);
  // ballot box
  const bx = x + w * 0.60, by = y + h * 0.30, bw = w * 0.30, bh = h * 0.48;
  p.fill(bx, by, bw, bh, [247, 240, 227], 1);
  p.fill(bx, by, bw, 4, [25, 22, 19], 0.96);
  p.fill(bx, by + bh - 4, bw, 4, [25, 22, 19], 0.96);
  p.fill(bx, by, 4, bh, [25, 22, 19], 0.96);
  p.fill(bx + bw - 4, by, 4, bh, [25, 22, 19], 0.96);
  p.fill(bx + bw * 0.18, by + h * 0.075, bw * 0.64, 5, [25, 22, 19], 0.96);
  drawText(p, 'VOTE', bx + bw / 2, by + bh * 0.62, { face: 'sansNarrowBold', size: h * 0.15, color: RED, align: 'center', tracking: 2 });
  p.fill(bx + bw * 0.08, by + bh * 0.72, bw * 0.84, 2, [25, 22, 19], 0.55);
  p.fill(bx + bw * 0.08, by + bh * 0.79, bw * 0.62, 2, [25, 22, 19], 0.35);
  // ballot going in
  fillPoly(p, [[bx + bw * 0.30, by + h * 0.045], [bx + bw * 0.58, by + h * 0.012], [bx + bw * 0.63, by + h * 0.075], [bx + bw * 0.35, by + h * 0.105]], [252, 247, 238], 1);
  p.fill(bx + bw * 0.36, by + h * 0.062, 8, 2, [25, 22, 19], 0.55);
  p.fill(bx + bw * 0.36, by + h * 0.078, 14, 2, [25, 22, 19], 0.55);
}

function tunnel(p: Page, x: number, y: number, w: number, h: number) {
  p.fill(x, y, w, h, [247, 240, 226], 1);
  halftone(p, x, y, w, h, [120, 100, 82], (u, v) => 0.13 * (0.7 + 0.3 * (1 - v)), 7, 0.5);
  // low ridge behind
  fillPoly(p, [[x, y + h * 0.50], [x + w * 0.20, y + h * 0.34], [x + w * 0.44, y + h * 0.46], [x + w * 0.68, y + h * 0.32], [x + w, y + h * 0.44], [x + w, y + h * 0.52], [x, y + h * 0.56]], [96, 88, 76], 0.35);
  const cx = x + w * 0.48, groundY = y + h * 0.70;
  const R = Math.min(w * 0.28, h * 0.44);
  // portal ring
  fillPoly(p, [[cx - R, groundY], [cx - R, groundY - R], [cx - R * 0.001, groundY - R], [cx + R, groundY - R], [cx + R, groundY]], [22, 20, 18], 0.0);
  circleSemi(p, cx, groundY, R, [22, 20, 18], 0.95, true);
  circleSemi(p, cx, groundY, R - 13, [247, 240, 226], 1, true);
  // interior: fire and smoke
  circleSemi(p, cx, groundY, R - 13, [247, 240, 226], 1, true);
  p.fill(cx - (R - 13), groundY - 2, (R - 13) * 2, 3, [22, 20, 18], 0.85);
  for (let i = 0; i < 4; i++) {
    const fx = cx - (R - 22) * 0.6 + i * (R - 22) * 0.4;
    fillPoly(p, [[fx - 10, groundY - 3], [fx - 2, groundY - h * 0.26], [fx + 5, groundY - h * 0.14], [fx + 12, groundY - 3]], RED, 0.95);
    fillPoly(p, [[fx - 4, groundY - 3], [fx, groundY - h * 0.16], [fx + 4, groundY - 3]], [244, 202, 148], 0.92);
  }
  // smoke rolling out of the mouth
  for (let i = 0; i < 8; i++) circle(p, cx + Math.sin(i * 1.7) * w * 0.05, groundY - R - h * 0.04 - i * h * 0.05, h * 0.045 + i * 1.7, [120, 111, 98], 0.20);
  // road, barrier and beacon
  p.fill(x, groundY, w, 2, [22, 20, 18], 0.75);
  for (let i = 0; i < 10; i++) p.fill(x + i * (w / 10), groundY + h * 0.05, w / 20, h * 0.018, RED, 0.8);
  p.fill(x, groundY + h * 0.078, w, 1, [22, 20, 18], 0.5);
  circle(p, x + w * 0.90, y + h * 0.10, 5, RED, 0.95);
}

function circleSemi(p: Page, cx: number, cy: number, r: number, c: RGB, alpha = 1, up = true) {
  const x0 = Math.max(0, Math.floor(cx - r - 1)), x1 = Math.min(W - 1, Math.ceil(cx + r + 1));
  const y0 = Math.max(0, Math.floor(cy - (up ? r : 0) - 1)), y1 = Math.min(H - 1, Math.ceil(cy + (up ? 1 : r) + 1));
  const SS = 4;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let hit = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const dx = x + (sx + 0.5) / SS - cx, dy = y + (sy + 0.5) / SS - cy;
        if (up ? dy > 0 : dy < 0) continue;
        if (dx * dx + dy * dy <= r * r) hit++;
      }
      if (hit) p.blend(x, y, c, (hit / (SS * SS)) * alpha);
    }
  }
}

function chip(p: Page, x: number, y: number, w: number, h: number) {
  p.fill(x, y, w, h, [247, 240, 226], 1);
  halftone(p, x, y, w, h * 0.45, [110, 100, 84], (u, v) => 0.16 * (1 - v), 7, 0.5);
  const cx = x + w * 0.52, cy = y + h * 0.60, s = h * 0.20;
  // board outline
  p.fill(cx - s * 2.4, cy - s * 1.2, s * 4.8, s * 2.4, [36, 42, 38], 0.16);
  p.fill(cx - s * 2.4, cy - s * 1.2, s * 4.8, 1.5, [36, 42, 38], 0.55);
  p.fill(cx - s * 2.4, cy + s * 1.2 - 1.5, s * 4.8, 1.5, [36, 42, 38], 0.55);
  p.fill(cx - s * 2.4, cy - s * 1.2, 1.5, s * 2.4, [36, 42, 38], 0.55);
  p.fill(cx + s * 2.4 - 1.5, cy - s * 1.2, 1.5, s * 2.4, [36, 42, 38], 0.55);
  // traces
  for (let i = 0; i < 8; i++) p.fill(cx - s * 2.1 + i * s * 0.6, cy - s * 0.9, 1, s * 1.8, [36, 42, 38], 0.18);
  // die
  p.fill(cx - s * 0.9, cy - s * 0.5, s * 1.8, s * 1.0, [24, 22, 19], 0.97);
  p.fill(cx - s * 0.28, cy - s * 0.20, s * 0.56, s * 0.40, RED, 0.85);
  for (let i = 0; i < 7; i++) p.fill(cx - s * 0.75 + i * s * 0.26, cy + s * 0.5, s * 0.09, s * 0.2, [36, 42, 38], 0.6);
  // heat
  for (let i = 0; i < 3; i++) {
    const hx = cx + s * (1.5 + i * 0.25), hy = cy - s * 0.2 + i * s * 0.3;
    strokePoly(p, [[hx - s * 0.16, hy], [hx, hy - s * 0.26], [hx + s * 0.16, hy]], 1.6, RED, 0.9);
  }
  drawText(p, '?', x + w * 0.10, y + h * 0.30, { face: 'serifBold', size: h * 0.20, color: RED, alpha: 0.85 });
  drawText(p, '?', x + w * 0.86, y + h * 0.24, { face: 'serifBold', size: h * 0.14, color: RED, alpha: 0.6 });
}

// ---------------------------------------------------------------------------
// layout

function rule(p: Page, x: number, y: number, w: number, t = 1, a = 0.8) {
  p.fill(x, y, w, t, RULE, a);
}

function doubleRule(p: Page, x: number, y: number, w: number) {
  p.fill(x, y, w, 3, INK, 0.9);
  p.fill(x, y + 5, w, 1, INK, 0.55);
}

function kicker(p: Page, s: string, x: number, baseline: number, size = 10.5) {
  drawText(p, s.toUpperCase(), x, baseline, { face: 'sansNarrowBold', size, color: RED, tracking: 1.7 });
}

function masthead(p: Page) {
  const m = 36;
  doubleRule(p, m, 20, W - m * 2);
  drawText(p, 'VOL. XII  ·  NO. 341', m, 44, { face: 'sansNarrowBold', size: 9.5, color: SOFT, tracking: 1.6 });
  drawText(p, 'SUNDAY EDITION', W - m, 44, { face: 'sansNarrowBold', size: 9.5, color: SOFT, tracking: 1.6, align: 'right' });
  // nameplate
  drawText(p, 'THE WORLD TODAY', W / 2, 118, { face: 'serifBold', size: 72, color: INK, align: 'center', tracking: 1.5 });
  p.fill(m, 128, W - m * 2, 2, INK, 0.92);
  p.fill(m, 133, W - m * 2, 1, INK, 0.5);
  // dateline strip
  drawText(p, 'SUNDAY, 6 DECEMBER 2026', m, 154, { face: 'sansBold', size: 13, color: INK, tracking: 1.4 });
  drawText(p, 'THE DAY IN ONE PAGE  ·  SEVEN STORIES', W / 2, 154, { face: 'sansNarrowBold', size: 11, color: SOFT, tracking: 1.5, align: 'center' });
  drawText(p, 'MORNING EDITION  ·  06:00 UTC', W - m, 154, { face: 'sansNarrowBold', size: 11, color: SOFT, tracking: 1.4, align: 'right' });
  p.fill(m, 162, W - m * 2, 1, INK, 0.35);
}

function leadBlock(p: Page) {
  const m = 36;
  const y = 176;
  kicker(p, LEAD.kicker, m, y + 2, 11);
  const size = 38;
  const lines = wrapText(LEAD.headline, 'serifBold', size, 552, -0.4);
  let baseline = y + 44;
  for (const line of lines.slice(0, 2)) {
    drawText(p, line, m, baseline, { face: 'serifBold', size, color: INK, tracking: -0.4 });
    baseline += size + 4;
  }
  const deck = 'Trump says the pilot is safe as Iran\'s foreign minister tells Doha the US has already lost its war aims';
  const deckLines = wrapText(deck, 'serifItalic', 16.5, 550);
  let dy = baseline + 6;
  for (const line of deckLines.slice(0, 2)) {
    drawText(p, line, m, dy, { face: 'serifItalic', size: 16.5, color: SOFT });
    dy += 20;
  }
  p.fill(m, dy - 11, 54, 2, RED, 0.9);
  if (process.env.DBG_LAYOUT) { console.error('lead head', lines.length, 'deck', deckLines.length, 'body', wrapText(LEAD.body, 'serif', 14.2, 548).length); console.error('DECK', JSON.stringify(deckLines)); const bl = wrapText(LEAD.body, 'serif', 14.2, 548); console.error('LEADBODY', JSON.stringify(bl)); }
  justify(p, LEAD.body, m, dy + 8, 548, 17.6, { face: 'serif', size: 14.2, color: [40, 35, 30] });
  drawText(p, LEAD.source.toUpperCase(), m, 428, { face: 'sansNarrowBold', size: 10, color: RED, tracking: 1.1 });
  // art
  p.fill(604, 176, 1, 246, RULE, 0.25);
  const ax = 620, ay = 176, aw = 368, ah = 234;
  scene(p, LEAD.scene, ax, ay, aw, ah);
  const cap = 'The F-16 went down near Hormuz; the pilot ejected and was rescued.';
  const capLines = wrapText(cap, 'sans', 10.8, aw);
  drawText(p, capLines[0], ax, 424, { face: 'sans', size: 10.8, color: SOFT });
  drawText(p, 'ILLUSTRATION  THE WORLD TODAY', ax, 438, { face: 'sansNarrowBold', size: 9, color: RED, tracking: 1.1 });
}

function card(p: Page, s: Story, x: number, y: number, w: number, h: number) {
  const artW = 150;
  scene(p, s.scene, x, y + 9, artW, h - 18);
  const tx = x + artW + 16;
  const tw = w - artW - 16;
  kicker(p, s.kicker, tx, y + 24, 10.5);
  const lines = wrapText(s.headline, 'serifBold', 21, tw, -0.2);
  let by = y + 48;
  for (const line of lines.slice(0, 2)) {
    drawText(p, line, tx, by, { face: 'serifBold', size: 21, color: INK, tracking: -0.2 });
    by += 21.5;
  }
  const bodyLines = wrapText(s.body, 'serif', 13.4, tw);
  if (process.env.DBG_LAYOUT) console.error('card', s.kicker, 'head', lines.length, 'body', bodyLines.length);
  let yy = by + 5;
  for (const line of bodyLines.slice(0, 3)) {
    drawText(p, line, tx, yy, { face: 'serif', size: 13.4, color: [48, 42, 36] });
    yy += 14.6;
  }
  drawText(p, s.source, tx, y + h - 8, { face: 'sansNarrowBold', size: 10.2, color: RED, tracking: 0.4 });
}

function cards(p: Page) {
  const m = 36;
  const gap = 26;
  const cw = (W - m * 2 - gap) / 2;
  rule(p, m, 444, W - m * 2, 1, 0.8);
  const rows = [456, 616, 776];
  const ch = 154;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 2; c++) {
    const i = r * 2 + c;
    card(p, STORIES[i], m + c * (cw + gap), rows[r], cw, ch);
  }
  p.fill(m + cw + gap / 2, 456, 1, 474, RULE, 0.18);
  for (let r = 1; r < 3; r++) rule(p, m, rows[r] - 8, W - m * 2, 1, 0.22);
}

function footer(p: Page) {
  const m = 36;
  rule(p, m, 944, W - m * 2, 1, 0.8);
  drawText(p, 'Compiled from BBC, Al Jazeera, AP, Reuters and Xinhua reports. All times UTC.', m, 962, { face: 'sans', size: 10, color: SOFT });
  drawText(p, 'SUNDAY 6 DECEMBER 2026', W - m, 962, { face: 'sansNarrowBold', size: 10, color: SOFT, tracking: 1.2, align: 'right' });
  drawText(p, 'One page. One day. The world.', W / 2, 980, { face: 'serifItalic', size: 11.5, color: [120, 108, 92], align: 'center' });
}

// ---------------------------------------------------------------------------
// PNG

let crcTable: Uint32Array | null = null;
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

function encodePNG(p: Page): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((W * 4 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0;
    raw.set(p.px.subarray(y * W * 4, (y + 1) * W * 4), y * (W * 4 + 1) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------

function main() {
  const p = new Page();
  if (process.env.SCENE) {
    p.fill(0, 0, W, H, [250, 246, 238]);
    scene(p, process.env.SCENE, 40, 60, Number(process.env.SW||600), Number(process.env.SH||420));
    const out = encodePNG(p);
    fs.writeFileSync('/tmp/scene.png', out);
    console.log('scene', process.env.SCENE, out.length);
    return;
  }
  masthead(p);
  leadBlock(p);
  cards(p);
  footer(p);
  const png = encodePNG(p);
  fs.mkdirSync('/output', { recursive: true });
  fs.writeFileSync('/output/entry.png', png);
  console.log('wrote /output/entry.png', png.length, 'bytes');
}

main();
