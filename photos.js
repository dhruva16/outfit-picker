// Photo cleanup for Outfit Picker: AI background removal, then crop, straighten and tidy up,
// so a phone photo of a shirt on a bed looks like a product shot.
// Also finds product photos online and downloads them safely.
const dns = require("dns").promises;
const net = require("net");

let sharp = null, removeBackground = null, loadError = null;
try { sharp = require("sharp"); } catch (e) { loadError = e; }
try { ({ removeBackground } = require("@imgly/background-removal-node")); } catch (e) { loadError = loadError || e; }
const available = () => !!(sharp && removeBackground);

// One photo at a time: background removal is heavy on CPU and memory.
let chain = Promise.resolve();
const serial = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

const MAX_SIDE = 1600;

async function normalizeInput(buf) {
  // Fix phone rotation, flatten, cap size. Returns a JPEG used as the "original".
  return sharp(buf, { failOn: "none" }).rotate()
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}

// Keep the main piece of clothing; drop specks and bits of other clothes at the edges.
function keepMainRegions(alpha, w, h) {
  const n = w * h, label = new Int32Array(n).fill(-1), sizes = [], touches = [];
  const stack = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (alpha[i] < 128 || label[i] !== -1) continue;
    const id = sizes.length; let sp = 0, size = 0, edge = false;
    stack[sp++] = i; label[i] = id;
    while (sp) {
      const p = stack[--sp]; size++;
      const x = p % w, y = (p - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
      if (x > 0 && label[p - 1] === -1 && alpha[p - 1] >= 128) { label[p - 1] = id; stack[sp++] = p - 1; }
      if (x < w - 1 && label[p + 1] === -1 && alpha[p + 1] >= 128) { label[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && label[p - w] === -1 && alpha[p - w] >= 128) { label[p - w] = id; stack[sp++] = p - w; }
      if (y < h - 1 && label[p + w] === -1 && alpha[p + w] >= 128) { label[p + w] = id; stack[sp++] = p + w; }
    }
    sizes.push(size); touches.push(edge);
  }
  if (!sizes.length) return false;
  const main = sizes.indexOf(Math.max(...sizes));
  // A pair of shoes is two regions; keep any region at least 25% of the biggest that isn't a sliver at the frame edge.
  const keep = sizes.map((s, i) => i === main || (s >= sizes[main] * 0.25 && !(touches[i] && s < sizes[main] * 0.5)));
  for (let i = 0; i < n; i++) {
    if (alpha[i] === 0) continue;
    const l = label[i];
    if (l === -1) {
      // Soft edge pixels: keep only if next to a kept region.
      const x = i % w;
      const nb = [x > 0 ? label[i - 1] : -1, x < w - 1 ? label[i + 1] : -1, i >= w ? label[i - w] : -1, i + w < n ? label[i + w] : -1];
      if (!nb.some(v => v !== -1 && keep[v])) alpha[i] = 0;
    } else if (!keep[l]) alpha[i] = 0;
  }
  return true;
}

function bbox(alpha, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (alpha[y * w + x] > 24) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

// Angle (degrees) to rotate so a clearly long item (trousers, a shoe side view) sits straight.
function deskewAngle(alpha, w, h) {
  let m = 0, sx = 0, sy = 0;
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) if (alpha[y * w + x] > 128) { m++; sx += x; sy += y; }
  if (m < 500) return 0;
  const cx = sx / m, cy = sy / m; let mxx = 0, myy = 0, mxy = 0;
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) if (alpha[y * w + x] > 128) {
    const dx = x - cx, dy = y - cy; mxx += dx * dx; myy += dy * dy; mxy += dx * dy;
  }
  const t = mxx + myy, d = Math.sqrt((mxx - myy) ** 2 + 4 * mxy * mxy);
  const l1 = (t + d) / 2, l2 = (t - d) / 2;
  if (l2 <= 0 || l1 / l2 < 2.4) return 0; // not elongated enough to judge
  const theta = 0.5 * Math.atan2(2 * mxy, mxx - myy) * 180 / Math.PI; // major axis angle from x-axis
  const fromH = theta, fromV = theta > 0 ? theta - 90 : theta + 90;
  const off = Math.abs(fromH) < Math.abs(fromV) ? fromH : fromV;
  return Math.abs(off) >= 3 && Math.abs(off) <= 25 ? -off : 0;
}

// Gentle contrast lift around the garment's own average brightness, so dull phone photos look
// crisper without changing what colour the clothes actually are.
function levels(rgba, n) {
  let sum = 0, count = 0; const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) if (rgba[i * 4 + 3] > 200) {
    const l = (rgba[i * 4] * 0.299 + rgba[i * 4 + 1] * 0.587 + rgba[i * 4 + 2] * 0.114) | 0; hist[l]++; sum += l; count++;
  }
  if (count < 200) return { a: 1, b: 0 };
  const mean = sum / count;
  const pct = p => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= count * p) return v; } return 255; };
  const spread = pct(0.95) - pct(0.05);
  // Flat, low-contrast photos get a bit more lift; already contrasty ones are left almost alone.
  const a = spread < 40 ? 1.12 : spread < 90 ? 1.08 : 1.03;
  return { a, b: mean * (1 - a) };
}

// Rebuilt photos sit on a plain grey backdrop, so trace it inwards from the frame instead of asking an
// AI remover, which leaves see-through patches in the cloth. Returns null if the backdrop isn't plain.
async function cutPlain(buf) {
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info, n = w * h, lab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) lab.set(rgb2lab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]), i * 3);
  const rim = [];
  for (let x = 0; x < w; x += 2) rim.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y += 2) rim.push(y * w, y * w + w - 1);
  const bg = [0, 1, 2].map(c => median(rim.map(i => lab[i * 3 + c])));
  // Backdrop may fall into soft shadow (darker), but not much lighter or more colourful.
  const isBg = i => { const d = lab[i * 3] - bg[0]; return d > -28 && d < 9 && Math.hypot(lab[i * 3 + 1] - bg[1], lab[i * 3 + 2] - bg[2]) < 6; };
  if (rim.filter(isBg).length < rim.length * 0.85) return null;
  const seen = new Uint8Array(n), st = new Int32Array(n); let sp = 0;
  for (const i of rim) if (!seen[i] && isBg(i)) { seen[i] = 1; st[sp++] = i; }
  while (sp) {
    const i = st[--sp], x = i % w;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w < n ? i + w : -1]) {
      if (j < 0 || seen[j] || !isBg(j) || Math.abs(lab[j * 3] - lab[i * 3]) > 3.5) continue;
      seen[j] = 1; st[sp++] = j;
    }
  }
  // Backdrop showing through a closed gap, such as between an arm and the body.
  for (let s = 0; s < n; s++) {
    if (seen[s] || !(Math.hypot(lab[s * 3] - bg[0], lab[s * 3 + 1] - bg[1], lab[s * 3 + 2] - bg[2]) < 4)) continue;
    const from = []; seen[s] = 2; st[sp++] = s;
    while (sp) {
      const i = st[--sp], x = i % w; from.push(i);
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w < n ? i + w : -1])
        if (j >= 0 && !seen[j] && Math.hypot(lab[j * 3] - bg[0], lab[j * 3 + 1] - bg[1], lab[j * 3 + 2] - bg[2]) < 4) { seen[j] = 2; st[sp++] = j; }
    }
    if (from.length < n * 0.003) for (const i of from) seen[i] = 3; // too small to be a gap: part of the item
  }
  for (let i = 0; i < n; i++) data[i * 4 + 3] = seen[i] === 1 || seen[i] === 2 ? 0 : 255;
  return { data, info };
}

async function cleanup(jpegBuf, plain) {
  let cut = plain ? await cutPlain(jpegBuf) : null;
  if (!cut) {
    const removed = await removeBackground(new Blob([jpegBuf], { type: "image/jpeg" }), { model: "medium", output: { format: "image/png" } });
    cut = await sharp(Buffer.from(await removed.arrayBuffer())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  }
  let { data, info } = cut;
  let { width: w, height: h } = info;
  const n = w * h, alpha = new Uint8Array(n);
  for (let i = 0; i < n; i++) { const a = data[i * 4 + 3]; alpha[i] = a < 20 ? 0 : a; }
  if (!keepMainRegions(alpha, w, h)) return null;
  // Shave one pixel off the edge so the old background's colour doesn't fringe the outline.
  // An exact backdrop trace keeps a little more of the blended edge, so it gets three passes.
  for (let pass = 0; pass < (plain ? 3 : 1); pass++) {
  if (pass) for (let i = 0; i < n; i++) alpha[i] = data[i * 4 + 3];
  for (let i = 0; i < n; i++) {
    const x = i % w;
    const m = Math.min(alpha[i], x > 0 ? alpha[i - 1] : 0, x < w - 1 ? alpha[i + 1] : 0, i >= w ? alpha[i - w] : 0, i + w < n ? alpha[i + w] : 0);
    data[i * 4 + 3] = m;
  }
  }
  for (let i = 0; i < n; i++) alpha[i] = data[i * 4 + 3];
  const box = bbox(alpha, w, h);
  if (!box) return null;
  const area = (box.x1 - box.x0 + 1) * (box.y1 - box.y0 + 1);
  let fg = 0; for (let i = 0; i < n; i++) if (alpha[i] > 128) fg++;
  if (fg < n * 0.02 || area < n * 0.03) return null; // found nothing worth keeping

  const { a, b } = levels(data, n);
  let img = sharp(data, { raw: { width: w, height: h, channels: 4 } })
    .extract({ left: box.x0, top: box.y0, width: box.x1 - box.x0 + 1, height: box.y1 - box.y0 + 1 });
  let buf = await img.png().toBuffer();

  // Straighten long items.
  const meta = await sharp(buf).raw().ensureAlpha().toBuffer({ resolveWithObject: true });
  const al = new Uint8Array(meta.info.width * meta.info.height);
  for (let i = 0; i < al.length; i++) al[i] = meta.data[i * 4 + 3];
  const ang = deskewAngle(al, meta.info.width, meta.info.height);
  if (ang) {
    buf = await sharp(buf).rotate(ang, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const r = await sharp(buf).raw().ensureAlpha().toBuffer({ resolveWithObject: true });
    const al2 = new Uint8Array(r.info.width * r.info.height);
    for (let i = 0; i < al2.length; i++) al2[i] = r.data[i * 4 + 3];
    const bx = bbox(al2, r.info.width, r.info.height);
    if (bx) buf = await sharp(buf).extract({ left: bx.x0, top: bx.y0, width: bx.x1 - bx.x0 + 1, height: bx.y1 - bx.y0 + 1 }).png().toBuffer();
  }

  // Tidy: contrast, a touch of colour and sharpness, soft edges, even padding.
  const rgb = await sharp(buf).removeAlpha().linear(a, b).modulate({ saturation: 1.06 }).sharpen({ sigma: 0.7 }).raw().toBuffer({ resolveWithObject: true });
  const alphaCh = await sharp(buf).extractChannel(3).blur(0.6).raw().toBuffer();
  const pad = Math.round(Math.max(rgb.info.width, rgb.info.height) * 0.03);
  const out = await sharp(rgb.data, { raw: { width: rgb.info.width, height: rgb.info.height, channels: 3 } })
    .joinChannel(alphaCh, { raw: { width: rgb.info.width, height: rgb.info.height, channels: 1 } })
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 8 }).toBuffer({ resolveWithObject: true });
  return { png: out.data, aspect: out.info.height / out.info.width };
}

// Returns { original: jpeg Buffer, cutout: png Buffer | null, aspect }
function processPhoto(buf, { plain = false } = {}) {
  if (!available()) return Promise.reject(Object.assign(new Error("Photo cleanup isn't installed"), { code: "no_cleanup" }));
  return serial(async () => {
    const original = await normalizeInput(buf);
    let cut = null;
    try { cut = await cleanup(original, plain); } catch (e) { console.error("cleanup failed:", e.message); }
    const meta = await sharp(original).metadata();
    return { original, cutout: cut ? cut.png : null, aspect: cut ? cut.aspect : meta.height / meta.width };
  });
}

/* ---------- safe downloads (product photos and pages) ---------- */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}
async function checkUrl(u) {
  let url; try { url = new URL(u); } catch { throw new Error("bad url"); }
  if (!/^https?:$/.test(url.protocol)) throw new Error("bad protocol");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) throw new Error("blocked host");
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some(a => privateIp(a.address))) throw new Error("blocked address");
  return url;
}
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
async function safeFetch(u, { accept, maxBytes, timeout = 15000 }) {
  let url = await checkUrl(u);
  for (let hop = 0; hop < 5; hop++) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
    let r;
    try { r = await fetch(url, { redirect: "manual", signal: ctl.signal, headers: { "User-Agent": UA, Accept: accept, "Accept-Language": "en" } }); }
    finally { clearTimeout(t); }
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { url = await checkUrl(new URL(r.headers.get("location"), url).toString()); continue; }
    if (!r.ok) throw new Error("HTTP " + r.status);
    const len = +r.headers.get("content-length") || 0;
    if (len > maxBytes) throw new Error("too large");
    const reader = r.body.getReader(); const chunks = []; let size = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > maxBytes) { reader.cancel(); throw new Error("too large"); } chunks.push(value); }
    return { buf: Buffer.concat(chunks), type: r.headers.get("content-type") || "", url: url.toString() };
  }
  throw new Error("too many redirects");
}
async function downloadImage(u) {
  const r = await safeFetch(u, { accept: "image/jpeg,image/png,image/webp,image/*;q=0.8", maxBytes: 15e6 });
  if (!/^image\//.test(r.type) && !/\.(jpe?g|png|webp|avif)(\?|$)/i.test(r.url)) throw new Error("not an image");
  if (sharp) await sharp(r.buf).metadata(); // throws if it isn't a readable image
  return r.buf;
}
// Pull the main product image(s) from a shop page.
async function pageImages(u) {
  const r = await safeFetch(u, { accept: "text/html,application/xhtml+xml", maxBytes: 4e6, timeout: 12000 });
  const html = r.buf.toString("utf8"), out = [];
  const add = s => { try { const abs = new URL(s.replace(/&amp;/g, "&").trim(), r.url).toString(); if (/^https?:/.test(abs) && !out.includes(abs)) out.push(abs); } catch {} };
  for (const re of [/<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["'][^>]*content=["']([^"']+)["']/gi,
                    /<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:image|twitter:image)["']/gi]) {
    let m; while ((m = re.exec(html))) add(m[1]);
  }
  const ld = html.match(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of ld) {
    const body = block.replace(/^<script[^>]*>|<\/script>$/gi, "");
    try {
      const walk = o => { if (!o || typeof o !== "object") return;
        if (Array.isArray(o)) return o.forEach(walk);
        if (/Product/i.test(String(o["@type"] || "")) && o.image) [].concat(o.image).forEach(x => add(typeof x === "string" ? x : x && (x.url || x.contentUrl) || ""));
        Object.values(o).forEach(v => typeof v === "object" && walk(v)); };
      walk(JSON.parse(body));
    } catch {}
  }
  const title = (html.match(/<title[^>]*>([^<]{0,200})/i) || [])[1] || "";
  return { images: out.slice(0, 3), title: title.replace(/\s+/g, " ").trim(), url: r.url };
}


/* ---------- colour: measure a cut-out's main colour and nudge it to a target ---------- */
const srgb2lin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lin2srgb = c => { c = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; return Math.max(0, Math.min(255, Math.round(c * 255))); };
const fLab = t => t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116;
const fInv = t => t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27);
function rgb2lab(r, g, b) {
  const R = srgb2lin(r), G = srgb2lin(g), B = srgb2lin(b);
  const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047, y = R * 0.2126 + G * 0.7152 + B * 0.0722, z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const fx = fLab(x), fy = fLab(y), fz = fLab(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function lab2rgb(L, a, b) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const x = fInv(fx) * 0.95047, y = fInv(fy), z = fInv(fz) * 1.08883;
  return [lin2srgb(x * 3.2406 - y * 1.5372 - z * 0.4986), lin2srgb(-x * 0.9689 + y * 1.8758 + z * 0.0415), lin2srgb(x * 0.0557 - y * 0.2040 + z * 1.0570)];
}
const hexLab = hex => { const n = parseInt(String(hex).replace("#", "").slice(0, 6), 16); return rgb2lab(n >> 16 & 255, n >> 8 & 255, n & 255); };
const median = arr => { arr.sort((x, y) => x - y); return arr[arr.length >> 1]; };
// The garment's base colour (Lab): the most common colour in a cut-out, so stripes, prints and
// buttons don't drag it off the way an average or median would.
function baseOf(data, n) {
  const step = Math.max(1, Math.floor(n / 60000)), px = [], bins = new Map(), Q = 8;
  for (let i = 0; i < n; i += step) if (data[i * 4 + 3] > 220) {
    const lab = rgb2lab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]); px.push(lab);
    const k = lab.map(v => Math.round(v / Q)).join(); bins.set(k, (bins.get(k) || 0) + 1);
  }
  if (px.length < 200) return null;
  let best = null, top = -1;
  for (const k of bins.keys()) {
    const [l, a, b] = k.split(",").map(Number); let c = 0;
    for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) c += bins.get([l + x, a + y, b + z].join()) || 0;
    if (c > top) { top = c; best = [l * Q, a * Q, b * Q]; }
  }
  const near = px.filter(p => deltaE(p, best) < 14);
  return [0, 1, 2].map(i => median(near.map(p => p[i])));
}
const rawOf = png => sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
async function mainColour(png) { const { data, info } = await rawOf(png); return baseOf(data, info.width * info.height); }
const deltaE = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
// Shift the base colour onto the target, keeping shading and texture. Pixels far from the base
// colour (stripes, prints, logos, buttons) are left alone, with a soft fade in between.
async function matchColour(png, targetHex, { patterned = false } = {}) {
  const { data, info } = await rawOf(png), n = info.width * info.height;
  const target = hexLab(targetHex), cur = baseOf(data, n);
  if (!cur) return { png, before: null, after: null };
  const before = deltaE(cur, target), d = target.map((v, i) => v - cur[i]);
  const full = patterned ? 14 : 30, none = patterned ? 34 : 60;
  for (let i = 0; i < n; i++) {
    if (data[i * 4 + 3] < 8) continue;
    const [l, a, b] = rgb2lab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
    const far = Math.hypot((l - cur[0]) * 0.6, a - cur[1], b - cur[2]);
    const w = far <= full ? 1 : far >= none ? 0 : (none - far) / (none - full);
    if (!w) continue;
    const [r, g, bb] = lab2rgb(Math.max(0, Math.min(100, l + d[0] * w)), a + d[1] * w, b + d[2] * w);
    data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = bb;
  }
  const after = deltaE(baseOf(data, n) || cur, target);
  const out = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png({ compressionLevel: 8 }).toBuffer();
  return { png: out, before, after };
}
async function onBackground(png, hex = "#ffffff") {
  return sharp(png).flatten({ background: hex }).jpeg({ quality: 90 }).toBuffer();
}

/* ---------- colours in words, so a correction says exactly what to change ---------- */
const labHex = lab => "#" + lab2rgb(...lab).map(v => v.toString(16).padStart(2, "0")).join("");
const NAMED = Object.entries({ black: "#141414", charcoal: "#36383b", grey: "#808080", "light grey": "#c4c6c8", white: "#fafafa", "off-white": "#f2efe6", cream: "#f3e7c9",
  beige: "#dccbac", khaki: "#b5a27c", tan: "#c49a6c", taupe: "#8f7f6f", brown: "#6b4628", "dark brown": "#3d2a1d", navy: "#1b2545", "cobalt blue": "#1f47a8", "mid blue": "#3f6db3",
  "denim blue": "#4a6285", "slate blue": "#55677a", "sky blue": "#8fc1ee", "powder blue": "#b4cbdf", "grey-blue": "#8d9cab", teal: "#1f6f78", "steel blue": "#46708f", turquoise: "#3fb8b0",
  "dark green": "#1f4030", green: "#3b8a4c", "sage green": "#8ba287", "olive green": "#6d6b3a", mint: "#b5dfc6", burgundy: "#6d1730", maroon: "#7a1a26", red: "#c0212b", "bright red": "#e8202a",
  pink: "#eea8b8", "hot pink": "#e0408a", purple: "#5d3a82", lavender: "#b7a6d6", mustard: "#c99a2c", yellow: "#f2d43c", orange: "#e67a2a", rust: "#a14a27" }).map(([n, h]) => [n, hexLab(h)]);
const colourName = lab => NAMED.reduce((b, x) => deltaE(x[1], lab) < deltaE(b[1], lab) ? x : b)[0];
const chroma = lab => Math.hypot(lab[1], lab[2]);
// e.g. "light, soft and greyish". Image models paint a plain "blue" far too vivid.
function colourLook(hex) {
  const lab = hexLab(hex), L = lab[0], C = chroma(lab);
  return [L < 14 ? "almost black" : L < 32 ? "very dark" : L < 48 ? "dark" : L < 68 ? "medium" : L < 85 ? "light" : "very light",
    C < 5 ? "neutral with no visible tint" : C < 14 ? "muted and greyish" : C < 28 ? "soft and muted, not bright" : C < 50 ? "moderately rich" : "vivid"].join(", ");
}
// What has to change to get from one colour to another, with sizes, e.g. "much darker, less vivid".
function colourChange(from, to) {
  const size = d => d > 22 ? "much " : d > 10 ? "" : "slightly ", out = [];
  const dL = to[0] - from[0], dC = chroma(to) - chroma(from);
  if (Math.abs(dL) > 3) out.push(size(Math.abs(dL)) + (dL < 0 ? "darker" : "lighter"));
  if (Math.abs(dC) > 4) out.push(size(Math.abs(dC)) + (dC < 0 ? "less vivid and greyer" : "richer"));
  const da = to[1] - from[1], db = to[2] - from[2];
  if (Math.abs(da) > 6 && Math.abs(da) >= Math.abs(db)) out.push(da > 0 ? "with more red in it" : "with less red in it");
  else if (Math.abs(db) > 6) out.push(db > 0 ? "warmer, with less blue in it" : "cooler, with more blue in it");
  return out.join(", ") || "only a touch different";
}

// The reader tends to name blues far more vivid than the cloth is. Keep its hue and lightness, but let the
// colour be only as vivid as the fabric in the photo supports, with room for dim or tinted light.
async function calmColour(hex, photo) {
  const m = await sharp(photo).metadata(), want = hexLab(hex);
  const crop = await sharp(photo).extract({ left: Math.round(m.width * .36), top: Math.round(m.height * .4), width: Math.round(m.width * .28), height: Math.round(m.height * .3) })
    .resize(200, 200, { fit: "fill" }).ensureAlpha().png().toBuffer();
  const cloth = await mainColour(crop);
  if (!cloth) return hex;
  const most = chroma(cloth) * Math.max(1, Math.min(1.5, want[0] / Math.max(1, cloth[0]))) + 6, now = chroma(want);
  return now <= most + 2 ? hex : labHex([want[0], want[1] * most / now, want[2] * most / now]);
}

/* ---------- which way up ---------- */
// Turn clockwise by 0/90/180/270, then mirror if needed.
async function orient(buf, turn, mirror) {
  let out = await sharp(buf).rotate().toBuffer();
  if (turn) out = await sharp(out).rotate(turn).toBuffer();
  if (mirror) out = await sharp(out).flop().toBuffer();
  return sharp(out).jpeg({ quality: 92 }).toBuffer();
}
// One picture with the photo turned four ways, labelled A to D. Picking the right view out of
// four is much easier for a model than naming a rotation angle.
async function turnSheet(buf) {
  const T = 480, parts = [];
  for (let i = 0; i < 4; i++) {
    const left = (i % 2) * T, top = (i >> 1) * (T + 40);
    parts.push({ input: await sharp(await orient(buf, i * 90, false)).resize(T - 12, T - 12, { fit: "contain", background: "#ffffff" }).toBuffer(), left: left + 6, top: top + 40 });
    parts.push({ input: Buffer.from(`<svg width="${T}" height="40"><text x="${T / 2}" y="31" text-anchor="middle" font-size="32" font-weight="700" font-family="Helvetica, Arial">${"ABCD"[i]}</text></svg>`), left, top });
  }
  return sharp({ create: { width: T * 2, height: (T + 40) * 2, channels: 3, background: "#ffffff" } }).composite(parts).jpeg({ quality: 88 }).toBuffer();
}

module.exports = { chroma, calmColour, labHex, colourName, colourLook, colourChange, orient, turnSheet, mainColour, matchColour, hexLab, deltaE, onBackground, available, loadError: () => loadError, processPhoto, downloadImage, pageImages, checkUrl };
