// Draws the owner wearing an outfit, the same way the rendered outfits were made: FLUX.2 klein replaces the clothes
// in their full-length photo, their real face is pasted back, and Sonnet compares the picture with the clothes.
// The photo and the pieces' pictures are personal and live only in ~/.outfit-picker/render-queue.
const fs = require("fs");
const path = require("path");
const os = require("os");
const sharp = require("sharp");
const studio = require("./studio");
const { photoId } = require("./shop");

const HOME = path.join(__dirname, "render-queue"), BASE = path.join(HOME, "base.jpg"), W = 768, H = 1152;
const available = () => studio.available() && fs.existsSync(BASE);
let known = null; const words = () => known || (known = (() => { try { return JSON.parse(fs.readFileSync(path.join(HOME, "pieces.json"), "utf8")); } catch { return {}; } })());

// Lines the real face up with the drawn one and pastes the inner face, matched for exposure. Numbers are measured on base.jpg.
const CX = 353, CY = 163, RX = 46, RY = 62;
async function face(drawn, to) {
  const raw = (f, grey) => { const s = sharp(f).resize(W, H).removeAlpha(); return (grey ? s.greyscale() : s).raw().toBuffer(); };
  const a = await raw(BASE, true), b = await raw(drawn, true); let best = { r: -1 };
  for (let sc = .92; sc <= 1.081; sc += .02) for (let dy = -26; dy <= 26; dy += 2) for (let dx = -26; dx <= 26; dx += 2) {
    let n = 0, sa = 0, sb = 0, aa = 0, bb = 0, ab = 0;
    for (let y = -60; y <= 60; y += 6) for (let x = -44; x <= 44; x += 6) { const p = a[(CY + y) * W + CX + x], q = b[Math.round(CY + dy + y * sc) * W + Math.round(CX + dx + x * sc)]; n++; sa += p; sb += q; aa += p * p; bb += q * q; ab += p * q; }
    const r = (ab - sa * sb / n) / Math.sqrt((aa - sa * sa / n) * (bb - sb * sb / n)); if (r > best.r) best = { r, dx, dy, sc };
  }
  const P = await raw(BASE), Q = await raw(drawn), { dx, dy, sc } = best, px = [], sum = [[0, 0], [0, 0], [0, 0]];
  for (let Y = Math.floor(CY + dy - RY * sc); Y <= CY + dy + RY * sc; Y++) for (let X = Math.floor(CX + dx - RX * sc); X <= CX + dx + RX * sc; X++) {
    const u = (X - CX - dx) / sc, v = (Y - CY - dy) / sc, d = Math.hypot(u / RX, v / RY); if (d >= 1) continue;
    const x0 = Math.floor(CX + u), y0 = Math.floor(CY + v), tx = CX + u - x0, ty = CY + v - y0, g = (x, y, c) => P[(y * W + x) * 3 + c], o = (Y * W + X) * 3;
    const col = [0, 1, 2].map(c => g(x0, y0, c) * (1 - tx) * (1 - ty) + g(x0 + 1, y0, c) * tx * (1 - ty) + g(x0, y0 + 1, c) * (1 - tx) * ty + g(x0 + 1, y0 + 1, c) * tx * ty);
    px.push([o, col, Math.min(1, (1 - d) / .28)]); for (let c = 0; c < 3; c++) { sum[c][0] += col[c]; sum[c][1] += Q[o + c]; }
  }
  const gamma = sum.map(([p, q]) => Math.log(q / px.length / 255) / Math.log(p / px.length / 255));
  for (const [o, col, w] of px) for (let c = 0; c < 3; c++) Q[o + c] = Math.round(Q[o + c] * (1 - w) + 255 * Math.pow(col[c] / 255, gamma[c]) * w);
  await sharp(Q, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 93 }).toFile(to);
  return best.r;
}

// A clean picture of a piece photographed in a shop, without the hanger, hands and shelves
async function cleanPhoto(seen, dir) {
  const crop = path.join(dir, seen.id + "-crop.jpg"), out = path.join(dir, seen.id + "-clean.png"), { width, height } = (await sharp(seen.photo).metadata());
  const b = seen.box, at = b ? { left: Math.floor(Math.max(0, b[0] - .03) * width), top: Math.floor(Math.max(0, b[1] - .03) * height), right: Math.floor(Math.min(1, b[2] + .03) * width), bottom: Math.floor(Math.min(1, b[3] + .03) * height) } : { left: 0, top: 0, right: width, bottom: height };
  await sharp(seen.photo).extract({ left: at.left, top: at.top, width: at.right - at.left, height: at.bottom - at.top }).resize({ width: 1024, height: 1024, fit: "inside" }).jpeg({ quality: 92 }).toFile(crop);
  await studio.generate({ input: crop, output: out, ...studio.promptFor({ ...seen.piece, scan: { recreate: `It is ${seen.words}.` } }), seed: Math.floor(Math.random() * 1e9) });
  return { ref: out, truth: crop };
}

function promptFor(set, wordsOf) {
  const of = c => set.filter(i => i.category === c), [outer] = of("outerwear"), [top, under] = of("top"), [bottom] = of("bottom"), [shoes] = of("shoes"), order = [outer, top, under, bottom, shoes].filter(Boolean);
  const say = i => `${wordsOf(i)} from image ${order.indexOf(i) + 2}`, shorts = /short/i.test((bottom.subtype || "") + " " + bottom.name), low = shorts ? "shorts" : "trousers", collar = /\bshirt\b|polo/i.test(`${top.subtype} ${top.name}`.replace(/t-?shirt/ig, ""));
  return { order, prompt: "Edit image 1. Keep the man exactly as he is in image 1: identical face, smile, hair, beard, head angle, body proportions, position in the frame and pose. Keep his natural medium-brown skin exactly as deep as in image 1; do not lighten it. "
    + `Replace only his clothes and shoes. He wears ${outer ? say(outer) + ", worn open over " : ""}${say(top)}${under ? `, over ${say(under)}, which only shows a little at the neck` : ""}, its hem hanging over the top of the ${low} so the waistband and belt are hidden.${collar || under ? "" : " No shirt collar under it."} On his legs: ${say(bottom)}.${shoes ? ` On his feet: ${say(shoes)}.` : " On his feet: plain white sneakers."} `
    + "His hands are bare, with no rings. Complete the picture so both shoes are fully visible standing on the floor. Plain light grey studio background, soft daylight, realistic full-length photo." };
}
const CHECK = (order, wordsOf) => `The first image is an AI-made picture of a man wearing an outfit. The others are photos of the pieces he should be wearing, in this order:
${order.map((i, n) => `- image ${n + 2}, ${i.category}: ${wordsOf(i)}`).join("\n")}
He must wear exactly these and nothing else, apart from a watch. Where words and photo disagree about colour, the words win. A photo may show other things around the piece: ignore them.
Judge like a sensible person choosing what to wear. Slightly lighter, darker or looser, folds, rolled sleeves, or small lettering and logo changes are fine. Only report what anyone would notice: a clearly different colour or kind of garment, the main print missing, a piece missing, an extra garment, a broken body or shoes, a garment melting into another, or a top's fabric showing again below the waistband.
Reply with only JSON: {"seen": "the outfit you see, top to bottom, with colours", "ok": true or false, "wrong": [{"part": "...", "now": "...", "should_be": "..."}]}`;

// Draws every outfit and calls done(outfit, file, note) as each one is finished. The drawing itself is one at a time (studio.js);
// checks run while the next outfit is being drawn.
// strict: a usage limit stops the drawing instead of letting an unchecked picture through.
async function drawAll({ sets, seen, ask, assetFile, done, failed, strict, tries = 2 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outfits-"));
  try {
    const clean = new Map(), wordsOf = i => { const s = seen.find(x => x.id === i.key); return s ? s.words : (words()[i.key] || words()[i.name] || {}).words || i.words || `the ${i.name.replace(/ \(.*\)$/, "")}`; };
    const picture = async i => {
      const s = seen.find(x => x.id === i.key);
      if (s) { if (!clean.has(s.id)) clean.set(s.id, cleanPhoto(s, dir)); return clean.get(s.id); }
      const k = words()[i.key] || words()[i.name], ref = k && k.ref && path.join(HOME, k.ref); if (ref && fs.existsSync(ref)) return { ref, truth: ref };
      const out = path.join(dir, i.key + ".jpg"); if (!fs.existsSync(out)) await sharp(assetFile(i.image || photoId(i))).flatten({ background: "#ffffff" }).resize({ width: 1024, height: 1024, fit: "inside" }).jpeg({ quality: 92 }).toFile(out);
      return { ref: out, truth: out };
    };
    let before = Promise.resolve(); // outfits join the drawing queue in the order given
    await Promise.all(sets.map(async (o, n) => {
      const turn = before; let ready; before = new Promise(r => ready = r); await turn;
      try {
        const { order, prompt } = promptFor(o.set, wordsOf), pics = []; for (const i of order) pics.push(await picture(i));
        let note = "", last = null, wrong = "", checked = false;
        for (let t = 0; t < tries; t++) {
          const raw = path.join(dir, `o${n}-${t}.png`), out = path.join(dir, `o${n}-${t}.jpg`);
          const drawn = studio.generate({ inputs: [BASE, ...pics.map(p => p.ref)], output: raw, prompt: prompt + note, width: W, height: H, seed: Math.floor(Math.random() * 1e9) }); ready(); await drawn;
          if (await face(raw, out) < .5) { note = " Keep his face, head size and position exactly as in image 1."; continue; }
          last = out;
          const c = await ask({ prompt: CHECK(order, wordsOf), files: [out, ...pics.map(p => p.truth)], model: "sonnet" }).catch(e => { if (strict && e && /rate_limited|no_claude/.test(e.code)) throw e; return null; });
          checked = !!c;
          if (!c || c.ok !== false) { wrong = ""; break; }
          const w = (Array.isArray(c.wrong) ? c.wrong : []).slice(0, 3); wrong = w.map(x => String(x.part)).join(" and ").slice(0, 80) || "something";
          note = " Important corrections, because the last picture was wrong: " + w.map(x => `${x.part} was ${x.now}, it must be ${x.should_be}`).join("; ").slice(0, 500) + ".";
        }
        if (!last) throw new Error("the face didn't match");
        await done(o, last, wrong ? `The ${wrong} didn't come out quite right in this picture.` : "", checked);
      } catch (e) { await failed(o, e); } finally { ready(); }
    }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const shortName = i => (words()[i.key] || words()[i.name] || {}).short || i.short || i.name.replace(/ \(.*\)$/, "");
module.exports = { available, drawAll, shortName };
