// Runs the local image model (studio.py) and rebuilds clothing photos into clean product shots.
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { colourLook } = require("./photos");

const PY = process.env.STUDIO_PYTHON || path.join(__dirname, "py", "bin", "python");
const SCRIPT = path.join(__dirname, "studio.py");
const IDLE_MS = 10 * 60 * 1000;   // free the model's memory after 10 idle minutes
const JOB_MS = 6 * 60 * 1000;

const available = () => fs.existsSync(PY) && fs.existsSync(SCRIPT);

let proc = null, buf = "", ready = null, idleTimer = null, seq = 0;
const waiting = new Map();

function start() {
  if (proc) return ready;
  proc = spawn(PY, [SCRIPT], { cwd: __dirname, env: { ...process.env, PYTHONUNBUFFERED: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  let resolveReady, rejectReady;
  ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
  proc.stdout.on("data", d => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const at = line.indexOf("@@STUDIO ");
      if (at < 0) continue;
      let msg; try { msg = JSON.parse(line.slice(at + 9)); } catch { continue; }
      if (msg.ready) { resolveReady(); continue; }
      const w = waiting.get(msg.id); if (!w) continue;
      waiting.delete(msg.id); clearTimeout(w.timer);
      msg.ok ? w.resolve() : w.reject(new Error(msg.error || "studio failed"));
    }
  });
  proc.stderr.on("data", d => { const s = String(d); if (/error|Traceback/i.test(s)) console.error("[studio]", s.trim().slice(0, 500)); });
  proc.on("exit", code => {
    for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(new Error("Photo studio stopped (" + code + ")")); }
    waiting.clear(); rejectReady(new Error("Photo studio didn't start")); proc = null; ready = null;
  });
  proc.on("error", e => rejectReady(e));
  return ready;
}
function touch() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (proc && !waiting.size) proc.kill(); }, IDLE_MS);
}

// One image at a time: the model uses the Mac's GPU fully.
let chain = Promise.resolve();
function generate({ input, inputs, output, prompt, width, height, seed }) {
  const run = async () => {
    await start();
    const id = ++seq;
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error("Photo studio took too long")); if (proc) proc.kill(); }, JOB_MS);
      waiting.set(id, { resolve, reject, timer });
    });
    proc.stdin.write(JSON.stringify({ id, input, inputs, output, prompt, width, height, seed, steps: 4 }) + "\n");
    try { await done; } finally { touch(); }
  };
  const p = chain.then(run, run); chain = p.catch(() => {}); return p;
}

// Step 1 (Haiku): read the owner's photo, work out which way up it is, and describe the item precisely.
// The owner checks these details before anything is rebuilt, so "unsure" is better than a guess.
const SCAN_PROMPT = `You are cataloguing one piece of clothing from someone's own phone photo so an image model can recreate it exactly.
The first image is their photo. It may have been taken sideways or upside down. The second image shows that same photo turned four ways, labelled A, B, C and D.

Which way up: pick the view where the item is the right way up, as it would be worn: neckline or collar at the top, waistband at the top with the legs or leg openings pointing down, shoe soles at the bottom. Find the collar, waistband, buttons, brand label or any readable text first and use them to decide.
Mirrored: only true if printed words read backwards in that upright view, like in a mirror. Upside-down text is not mirrored. If there is no readable text, answer false.

True colour: phone photos are often taken under tinted indoor light, on coloured bedsheets or with the person's shadow across the item. Report the colour as it would look in daylight, judged from the unshadowed part. Look at white or grey areas (labels, buttons) to judge the lighting. The main colour is the base fabric colour, not the stripes or print.
Sleeves: only say long or short if you can actually see where a sleeve ends. If the item is folded so the sleeve ends are hidden, answer "unsure". Never guess from the kind of shirt.

Reply with only JSON:
{"upright_view": "A" | "B" | "C" | "D",
 "mirrored": true | false,
 "name": "short name like \\"Navy oxford shirt\\"",
 "category": "top" | "bottom" | "dress" | "outerwear" | "shoes" | "accessory",
 "subtype": "e.g. t-shirt, shirt, polo, jeans, chinos, shorts, sneakers",
 "laid": "folded" | "flat" | "hanging" | "worn" (flat = opened out with its whole shape visible),
 "whole_item_visible": true | false (false if folded, bunched up, or cut off by the edge of the photo),
 "product_photo": true | false (true if this is already a clean shop photo on a plain background),
 "sleeve_ends_visible": true | false,
 "sleeves": "long" | "short" | "three-quarter" | "sleeveless" | "unsure" | "none" (none = not a top, jacket or dress),
 "length": "for bottoms: full-length, cropped or shorts; otherwise regular, cropped or longline",
 "neckline": "e.g. crew neck, button-down collar, spread collar, polo collar, hood, none",
 "closure": "e.g. full button front, half placket, zip, pullover, none",
 "main_colour": {"name": "precise everyday name, e.g. navy blue, off-white, olive green, charcoal", "hex": "#rrggbb true colour"},
 "other_colours": [{"name": "...", "hex": "#rrggbb", "where": "e.g. collar trim, stripes, logo"}],
 "pattern": "solid" | "striped" | "checked" | "printed" | "textured" | "other",
 "pattern_detail": "e.g. thin white vertical pinstripes; or empty",
 "prints": [{"what": "e.g. Metallica logo in red gothic letters", "where": "centre chest"}],
 "fabric": "best guess, e.g. cotton, linen, denim, pique, suede",
 "fit": "slim" | "regular" | "relaxed" | "oversized" | "n/a",
 "formality": 1-5 (1 loungewear, 2 casual, 3 smart casual, 4 business, 5 formal),
 "warmth": 1-5 (1 very light, 3 medium, 5 heavy),
 "recreate": "one or two sentences describing how the item looks laid flat from the front: colours by name, collar, buttons, prints and where they sit. Do not mention sleeve length."}`;

function sleeveWords(v) {
  if (!v) return "";
  return { long: "LONG sleeves reaching all the way to the wrists, with cuffs", short: "short sleeves", "three-quarter": "three-quarter length sleeves",
    sleeveless: "no sleeves", none: "" }[v] || "";
}

// What the owner confirmed always wins over what the scan guessed.
const SLEEVED = ["top", "outerwear", "dress"];
function facts(item) {
  const sc = item.scan || {}, names = item.colors || [], hexOk = /^#[0-9a-f]{6}$/i.test(item.colorHex || "");
  const seen = [item.sleeves, sc.sleeves].find(v => v && v !== "unsure" && v !== "none");
  return {
    what: item.subtype || sc.subtype || item.category || "garment",
    colour: { name: names[0] || (sc.main_colour || {}).name || "", hex: hexOk ? item.colorHex : (sc.main_colour || {}).hex || null },
    others: names.slice(1).map(n => (sc.other_colours || []).find(c => c.name.toLowerCase() === n) || { name: n }),
    sleeves: SLEEVED.includes(item.category) ? seen || "" : "",
    pattern: item.pattern || sc.pattern || "solid",
  };
}

// Step 2 (local model): rebuild it as a clean product photo, using the confirmed details.
function promptFor(item, retryNote) {
  const sc = item.scan || {}, f = facts(item);
  const bg = f.colour.hex && lum(f.colour.hex) > 0.6 ? "dark charcoal grey" : "very light grey";
  const parts = [`Turn the reference photo into a clean e-commerce product photo of this exact ${f.what}.`];
  if (sc.recreate && !item.detailsEdited) parts.push(sc.recreate);
  if (f.colour.name) parts.push(`The garment's main colour is ${f.colour.name}${f.colour.hex ? ` (${f.colour.hex}): ${colourLook(f.colour.hex)}` : ""}. Reproduce this exact shade; do not make it brighter, more saturated, lighter or darker.`);
  if (f.others.length) parts.push(`Other colours: ${f.others.map(c => c.name + (c.where ? " on the " + c.where : "")).join(", ")}.`);
  const sl = sleeveWords(f.sleeves); if (sl) parts.push(`It has ${sl}.`);
  if (sc.neckline && sc.neckline !== "none") parts.push(`Collar/neckline: ${sc.neckline}.`);
  if (sc.closure && sc.closure !== "none") parts.push(`Closure: ${sc.closure}.`);
  if (f.pattern !== "solid") parts.push(`Pattern: ${f.pattern === sc.pattern && sc.pattern_detail || f.pattern}.`);
  for (const pr of (sc.prints || []).slice(0, 3)) if (pr && pr.what) parts.push(`Keep the ${pr.what}${pr.where ? " on the " + pr.where : ""}.`);
  if (item.rebuildNote) parts.push(`From the owner: ${item.rebuildNote}.`);
  let pose;
  if (item.category === "bottom") pose = `Laid perfectly flat seen from directly above, front side up, ${/short/i.test(f.what + " " + (sc.length || "")) ? "shorts" : "both legs straight, full length,"} waistband at the top, smoothed out with no wrinkles.`;
  else if (item.category === "shoes") pose = "A single shoe in a clean side profile view facing left.";
  else if (item.category === "accessory") pose = "Laid flat seen from directly above, neatly arranged.";
  else pose = `Laid perfectly flat seen from directly above, front side up, completely unfolded and symmetrical, ${f.sleeves === "long" ? "both long sleeves fully extended down and slightly out to the sides so the full sleeve length and cuffs are visible" : f.sleeves === "sleeveless" ? "armholes visible" : "sleeves spread out to the sides"}, collar at the top, smoothed out with no wrinkles.`;
  parts.push(pose);
  parts.push(`Keep the same fabric texture and every logo, print, stripe, button and trim in the same place. Plain seamless ${bg} studio background, soft even neutral white lighting, sharp focus, realistic photo. Only this one item: no person, no mannequin, no hanger, no bed, no other clothes or objects.`);
  if (retryNote) parts.push(`Important corrections, because the previous picture was wrong: ${retryNote}`);
  return {
    prompt: parts.join(" "),
    width: item.category === "shoes" ? 1024 : 768,
    height: item.category === "shoes" ? 768 : 1024,
  };
}
function lum(hex) { const n = parseInt(hex.slice(1, 7), 16); return (0.299 * (n >> 16 & 255) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255)) / 255; }

// Step 3 (Haiku): does the rebuild match the original, above all in colour and type?
// Don't add the measured colour of the rebuild here: the reviewer then trusts the number and passes colours that look wrong.
const CHECK_PROMPT = (item, want) => {
  const f = facts(item), hex = want || f.colour.hex;
  return `The first image is someone's own phone photo of a piece of clothing (it may be folded, crumpled, in shadow or under tinted lighting). The second image is an AI-made product photo meant to show the SAME item.
The owner has confirmed these facts: it is a ${f.what}${f.colour.name ? `, its main colour is ${f.colour.name}${hex ? ` (about ${hex})` : ""}` : ""}${f.sleeves ? `, and it has ${f.sleeves === "sleeveless" ? "no" : f.sleeves} sleeves` : ""}. Judge the second image against these facts first, then against the photo. If the photo is folded, do not mark the rebuild down for showing parts the photo hides.
- colour_match: is the main colour the same hue and shade? Navy vs black, white vs grey, olive vs brown, or a noticeably lighter or darker shade is NOT a match.
- type_match: the same kind of garment, with the same collar or neckline?
- sleeves_match: the confirmed sleeve length? True if it has no sleeves to judge.
- look_match: the same pattern, and the main prints and logos present in roughly the same places? A missing, extra or clearly different print or logo is NOT a match. Slight redrawing is fine.
  The small lettering on labels inside the collar or waistband, and tiny text under a logo, can't be drawn legibly: ignore it everywhere, including in changes and the score.
- undamaged: is the item in the second image whole and solid? Holes, see-through or faded patches, smudges or ragged edges are damage.
Reply with only JSON: {"colour_match": true|false, "type_match": true|false, "sleeves_match": true|false, "look_match": true|false, "undamaged": true|false, "score": 0-10,
 "true_colour": {"name": "precise name of the garment's real main colour, e.g. dark greyish navy", "hex": "#rrggbb"},
 "changes": [{"part": "e.g. sleeves, collar, left chest logo, stripes", "now": "exactly what the second image shows", "should_be": "exactly what it must show instead"}],
 "problems": "one short sentence summing up what is wrong, empty if nothing"}
true_colour: work it out from the well-lit part of the photo, allowing for tinted light. Always fill it in.
changes: everything someone must redraw to make the second image right, most important first, at most 4, empty if nothing. Be concrete. Never write only "too bright", "wrong" or "different": say what is there and what should be there. Leave the main colour out, true_colour covers it.`;
};

// For real photos with the background removed: was the item cut out properly?
const CUT_PROMPT = `The first image is someone's own photo of a piece of clothing. The second image is the same photo after the background was removed and replaced with plain white.
- whole: is the entire item still there, with no part missing or eaten away?
- clean: is the background fully gone, with no bedding, floor, hands, feet or other clothes left?
Reply with only JSON: {"whole": true|false, "clean": true|false, "problems": "short note, empty if nothing"}`;

const VERIFY_PROMPT = n => `The first image is someone's own phone photo of a piece of clothing they own. Images 2 to ${n + 1} are product photos found online.
For each online photo, judge whether it shows the SAME item: same type of garment, same main colour and shade, and the same prints, logos, text or pattern. A different colour of the same design is NOT a match (for example a black tee with the same logo when theirs is white).
Reply with only JSON: {"ratings": [{"n": 2, "same_item": true|false, "colour_ok": true|false, "score": 0-10}, ...]} with one entry per online photo, using its image number.`;

module.exports = { available, generate, promptFor, facts, SLEEVED, SCAN_PROMPT, CHECK_PROMPT, CUT_PROMPT, VERIFY_PROMPT, stop: () => proc && proc.kill() };
