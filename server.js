// Wardrobe — local server. Needs Node 18 or newer; photo cleanup uses the packages in package.json.
// Run: node server.js   then open http://localhost:3000
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const { spawn, execFile } = require("child_process");
const photos = require("./photos");
const studio = require("./studio");
const telegram = require("./telegram");
const auto = require("./auto");
let sharp = null; try { sharp = require("sharp"); } catch {}

const ROOT = __dirname;
const DATA = path.join(ROOT, "data");
const ASSETS = path.join(DATA, "assets");
const DB_FILE = path.join(DATA, "db.json");
fs.mkdirSync(ASSETS, { recursive: true });

// Minimal .env loader
try {
  for (const line of fs.readFileSync(path.join(ROOT, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const PORT = +process.env.PORT || 3000;
const MODEL = process.env.CLAUDE_MODEL || "sonnet";
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
let claudeReady = false;
execFile(CLAUDE_BIN, ["--version"], (err, out) => {
  claudeReady = !err;
  console.log(claudeReady ? `  Using Claude Code ${String(out).trim()} (model: ${MODEL})\n` : "  Claude Code not found. Install it and run `claude` once to sign in, then restart.\n");
});

let db = {};
try { db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch {}
let saveTimer;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  }, 100);
}
const newId = () => crypto.randomBytes(10).toString("hex");

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function fail(res, code, errCode, message) { send(res, code, { error: { code: errCode, message } }); }
function readBody(req, limit = 40e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", c => { size += c.length; if (size > limit) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}
const validPath = p => typeof p === "string" && /^[A-Za-z0-9_\-\/]+$/.test(p) && !p.includes("..");

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

// ---------- Claude ----------
function parseJsonLoose(text) {
  try { return JSON.parse(text); } catch {}
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }
  const a = text.search(/[\[{]/), b = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
  return undefined;
}
// Calls Claude Code in headless mode (`claude -p`), using your Claude Code sign-in. No API key needed.
// Claude 2 (its own folder) does the work. Claude 1 (the everyday sign-in, ~/.claude) steps in only while
// Claude 2 is signed out, never because of a usage limit or any other error.
const MAIN_DIR = path.join(os.homedir(), ".claude");
const APP_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude-account2");
let usingMain = false;
async function runClaude(args, cwd) {
  try {
    const out = await runAs(APP_DIR, args, cwd);
    if (usingMain) { usingMain = false; console.log("  Claude 2 is signed in again, using it"); }
    return out;
  } catch (e) {
    if (e.code !== "no_claude" || !e.signedOut || path.resolve(APP_DIR) === MAIN_DIR) throw e;
    if (!usingMain) { usingMain = true; console.log("  Claude 2 isn't signed in, using Claude 1"); }
    // Claude 1 has personal instructions, hooks and connectors: keep them out of the app's requests.
    return runAs(MAIN_DIR, [...args, "--setting-sources", "", "--strict-mcp-config"], cwd);
  }
}
const SIGNED_OUT = /not logged in|\/login\b|log ?in again|authentication_error|failed to authenticate|oauth token|invalid api key/i;
function runAs(dir, args, cwd) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    // Always use a Claude Code sign-in, never an API key.
    delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.CLAUDE_CODE_OAUTH_TOKEN;
    // The everyday sign-in is only found when no folder is named.
    if (dir === MAIN_DIR) delete env.CLAUDE_CONFIG_DIR; else env.CLAUDE_CONFIG_DIR = dir;
    const child = spawn(CLAUDE_BIN, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject({ code: "upstream_error", message: "Claude Code took too long" }); }, 240000);
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => err += d);
    child.on("error", () => { clearTimeout(timer); reject({ code: "no_claude", message: "Claude Code not found" }); });
    child.on("close", () => {
      clearTimeout(timer);
      let j; try { j = JSON.parse(out); } catch {}
      const said = String(j ? (j.is_error ? j.result || err : "") : err || out);
      if (SIGNED_OUT.test(said)) return reject({ code: "no_claude", signedOut: true, message: "Claude isn't signed in" });
      if (!j) return reject({ code: "upstream_error", message: (err || out || "Claude Code failed").slice(0, 300) });
      if (j.is_error) {
        const msg = String(j.result || err || "");
        return reject({ code: /limit|rate/i.test(msg) ? "rate_limited" : /log ?in|auth/i.test(msg) ? "no_claude" : "upstream_error", message: msg.slice(0, 300) });
      }
      resolve(String(j.result || ""));
    });
  });
}
async function askClaude({ prompt, images = [], web = false, files: extraFiles = [], model }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wardrobe-"));
  try {
    const files = [];
    images.slice(0, 5).forEach((d, i) => {
      const m = String(d).match(/^data:image\/(jpeg|png|webp|gif);base64,(.+)$/);
      if (!m) return;
      const f = path.join(dir, `image-${i + 1}.${m[1] === "jpeg" ? "jpg" : m[1]}`);
      fs.writeFileSync(f, Buffer.from(m[2], "base64"));
      files.push(f);
    });
    files.push(...extraFiles);
    let full = prompt;
    if (files.length) full = `First use the Read tool to look at ${files.length === 1 ? "this image" : "these images"}:\n${files.join("\n")}\n\n` + full;
    full += "\n\nReply with only the JSON, no other text.";
    const tools = [files.length ? "Read" : null, web ? "WebSearch" : null].filter(Boolean);
    const args = ["-p", full, "--output-format", "json", "--model", ["haiku", "sonnet", "opus"].includes(model) ? model : MODEL];
    if (tools.length) args.push("--allowedTools", tools.join(","));
    const text = await runClaude(args, dir);
    const val = parseJsonLoose(text);
    if (val === undefined) throw { code: "invalid_json", message: "Could not parse reply" };
    return val;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- Photos ----------
const ITEM_PREFIX = "data/users/local/items/";
const assetPath = id => path.join(ASSETS, id);
function saveAsset(buf, ext) { const id = newId() + "." + ext; fs.writeFileSync(assetPath(id), buf); return id; }
function dropAsset(id) { if (/^[a-f0-9]+\.(jpg|png|webp)$/.test(id || "")) fs.rmSync(assetPath(id), { force: true }); }
function itemDoc(itemId) {
  if (!/^[A-Za-z0-9_-]+$/.test(itemId || "")) return null;
  const key = ITEM_PREFIX + itemId; return db[key] ? key : null;
}
async function storeProcessed(buf) {
  const r = await photos.processPhoto(buf);
  return { originalId: saveAsset(r.original, "jpg"), cutoutId: r.cutout ? saveAsset(r.cutout, "png") : null, aspect: r.aspect };
}

const FIND_PROMPT = item => `You are helping someone get a clean product photo for a piece of clothing they own, so their wardrobe app looks good.
The image above is their own photo of it. Their notes on it: ${item.name || ""}; ${item.category || ""}${item.subtype ? "/" + item.subtype : ""}; colors ${(item.colors || []).join(", ")}; pattern ${item.pattern || "?"}; fabric ${item.fabric || "?"}. ${item.description || ""}

1. Work out exactly what it is. Look for a brand, logo, label, print or distinctive detail.
2. Use web search to find product pages (brand site or big retailers) selling this exact item IN THE SAME COLOUR. If you can't find the exact one, find the closest match: same type, same colour, same print or pattern, same cut. Never suggest a different colour of the same design.
3. Prefer pages whose main photo shows the item on its own on a plain background, not worn by a model.

Reply with only JSON:
{"identified": "short description of what it is, brand and model if known",
 "confidence": "exact" | "close" | "similar",
 "pages": [{"url": "product page URL", "title": "product name", "match": "exact" | "close" | "similar"}]}
Give up to 6 pages, best match first. Only include URLs you actually found.`;

// Download the candidates and have Claude compare each with the owner's photo; keep only real matches.
async function verifyCandidates(ownPath, cands) {
  if (!cands.length || !sharp) return [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-"));
  try {
    const got = (await Promise.all(cands.map(async (c, i) => {
      try { const b = await photos.downloadImage(c.image); const f = path.join(dir, `online-${i + 1}.jpg`);
        await sharp(b).flatten({ background: "#ffffff" }).resize({ width: 800, height: 800, fit: "inside" }).jpeg({ quality: 85 }).toFile(f); return { c, f }; }
      catch { return null; }
    }))).filter(Boolean);
    if (!got.length) return [];
    const res = await askClaude({ prompt: studio.VERIFY_PROMPT(got.length), files: [ownPath, ...got.map(g => g.f)] });
    const out = [];
    for (const rt of (Array.isArray(res.ratings) ? res.ratings : [])) {
      const g = got[(+rt.n || 0) - 2]; const score = +rt.score || 0;
      if (!g || rt.same_item === false || rt.colour_ok === false || score < 6) continue;
      out.push({ ...g.c, match: score >= 8 ? "exact" : "close", score });
    }
    return out.sort((a, b) => b.score - a.score);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/* The photo flow: read (Haiku) -> the owner checks the details -> rebuild (local model) -> compare (Haiku) -> use or review.
   Item fields: scanV (read by this version), confirmed (owner checked the details), rebuilt (photo is up to date with them),
   turn/mirror/uprightId (straightened copy; originalId is never changed), draft (a new photo waiting for the owner). */
const SCAN_V = 3;
const CATS = ["top", "bottom", "dress", "outerwear", "shoes", "accessory"];
const SLEEVES = ["long", "short", "three-quarter", "sleeveless", "unsure", "none"];
const hexOk = h => /^#[0-9a-f]{6}$/i.test(String(h || ""));
const err = (code, message) => Object.assign(new Error(message), { code });
const isFatal = e => e && (e.code === "rate_limited" || e.code === "no_claude");
function ownPhoto(item) {
  for (const id of [item && item.uprightId, item && item.originalId]) if (id && fs.existsSync(assetPath(id))) return assetPath(id);
  throw err("not_found", "photo missing");
}

// Save a straightened copy. Anything made from the old way up is out of date after this.
async function setTurn(key, turn, mirror) {
  const item = db[key], src = item && item.originalId && assetPath(item.originalId);
  if (!src || !fs.existsSync(src)) throw err("not_found", "photo missing");
  turn = ((Math.round(turn / 90) * 90) % 360 + 360) % 360; mirror = !!mirror;
  if ((item.turn || 0) === turn && !!item.mirror === mirror) return;
  const uprightId = turn || mirror ? saveAsset(await photos.orient(fs.readFileSync(src), turn, mirror), "jpg") : null;
  const cur = db[key]; if (!cur) { dropAsset(uprightId); return; }
  db[key] = { ...cur, turn, mirror, uprightId, cutoutId: null, useCutout: false, rebuilt: false, fixNote: null }; persist();
  dropAsset(cur.uprightId); dropAsset(cur.cutoutId);
}

const scanning = new Map();
function scanItem(key) {
  if (scanning.has(key)) return scanning.get(key);
  const job = (async () => {
    const item = db[key];
    if (!item || !item.originalId || !fs.existsSync(assetPath(item.originalId))) throw err("not_found", "photo missing");
    if (!photos.available()) throw err("no_cleanup", "Photo cleanup isn't installed");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-"));
    let r;
    try {
      const orig = fs.readFileSync(assetPath(item.originalId)), a = path.join(dir, "photo.jpg"), b = path.join(dir, "four-ways.jpg");
      await sharp(orig).rotate().resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 88 }).toFile(a);
      fs.writeFileSync(b, await photos.turnSheet(orig));
      r = await askClaude({ prompt: studio.SCAN_PROMPT, files: [a, b], model: "haiku" });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }

    const str = (v, n) => String(v || "").slice(0, n), list = v => (Array.isArray(v) ? v : []);
    const mc = r.main_colour && hexOk(r.main_colour.hex) ? { name: str(r.main_colour.name, 40), hex: r.main_colour.hex.toLowerCase() } : null;
    let sleeves = SLEEVES.includes(r.sleeves) ? r.sleeves : "unsure";
    if ((sleeves === "long" || sleeves === "short") && r.sleeve_ends_visible === false) sleeves = "unsure";
    const scan = {
      sleeves, length: str(r.length, 30), neckline: str(r.neckline, 60), closure: str(r.closure, 60), main_colour: mc, laid: str(r.laid, 12),
      other_colours: list(r.other_colours).slice(0, 4).filter(c => c && c.name).map(c => ({ name: str(c.name, 40), hex: hexOk(c.hex) ? c.hex : null, where: str(c.where, 60) })),
      pattern: str(r.pattern || "solid", 20), pattern_detail: str(r.pattern_detail, 120),
      prints: list(r.prints).slice(0, 4).filter(x => x && x.what).map(x => ({ what: str(x.what, 100), where: str(x.where, 60) })),
      subtype: str(r.subtype, 40), recreate: str(r.recreate, 600), at: Date.now(),
    };
    if (!db[key]) return { ok: false };
    const mine = db[key].edited || {}; // fields the owner has changed by hand
    if (!mine.turn) await setTurn(key, Math.max(0, "ABCD".indexOf(str(r.upright_view, 1).toUpperCase())) * 90, r.mirrored === true);
    const cur = db[key]; if (!cur) return { ok: false };
    const first = !cur.tagged || !cur.category; // items tagged earlier keep their name, type, dressiness and warmth
    const patch = { scan, scanV: SCAN_V, fixNote: null, confirmed: false, rebuilt: false, detailsEdited: false, tagged: true };
    const put = (k, v) => { if (v && !mine[k]) patch[k] = v; };
    if (first) {
      put("name", str(r.name || cur.name || "Item", 80));
      put("category", CATS.includes(r.category) ? r.category : cur.category);
      for (const k of ["formality", "warmth"]) if (+r[k] >= 1 && +r[k] <= 5) put(k, Math.round(+r[k]));
    }
    if (!(patch.category || cur.category)) patch.tagged = false;
    put("subtype", scan.subtype);
    if (mc) { put("colorHex", mc.hex); put("colors", [mc.name, ...scan.other_colours.map(c => c.name)].slice(0, 3).map(x => x.toLowerCase())); }
    put("pattern", scan.pattern); put("fabric", str(r.fabric, 30).toLowerCase()); put("fit", str(r.fit, 20));
    // Real photos are better than a redraw when the item is already clean, or has a print and its whole shape is visible.
    put("photoStyle", r.product_photo === true || (scan.prints.length && scan.laid === "flat" && r.whole_item_visible === true) ? "real" : "rebuild");
    patch.description = scan.recreate.slice(0, 240);
    db[key] = { ...cur, ...patch }; persist();
    return { ok: true, scan };
  })();
  scanning.set(key, job); job.finally(() => scanning.delete(key)).catch(() => {});
  return job;
}

// Ask Haiku to compare two pictures. A failed call is retried on its own: it says nothing about the photo.
async function compare(prompt, files) {
  for (let i = 0; ; i++) {
    try { return await askClaude({ prompt, files, model: "haiku" }); }
    catch (e) { if (isFatal(e)) throw e; if (i) { console.error("check failed:", e.message || e); return null; } }
  }
}

async function cleanRealPhoto(item, dir) {
  const own = ownPhoto(item), r = await photos.processPhoto(fs.readFileSync(own));
  if (!r.cutout) throw err("no_cutout", "Couldn't separate this item from its background");
  const flat = path.join(dir, "cut.jpg"); fs.writeFileSync(flat, await photos.onBackground(r.cutout));
  const c = await compare(studio.CUT_PROMPT, [own, flat]);
  return { r, pass: !!c && c.whole === true && c.clean === true, score: null, problems: c ? c.problems : "The check didn't run" };
}

// Turn a rejection into exact instructions for the image model: what it drew, and what it must draw instead.
function correction(drawn, want, wantName, changes, colourWrong) {
  const out = [];
  if (colourWrong && drawn && want) {
    const to = photos.hexLab(want);
    out.push(`The main colour came out ${photos.colourName(drawn)} (${photos.labHex(drawn)}). It must be ${wantName || photos.colourName(to)} (${want}), which is ${photos.colourChange(drawn, to)}. Match that shade exactly and do not go past it.`);
  }
  for (const c of changes) out.push(`${c.part}: it was drawn as ${c.now}; it must be ${c.should_be}.`);
  return out.join(" ").slice(0, 900);
}

async function rebuildPhoto(item, dir) {
  if (!studio.available()) throw err("no_studio", "Photo studio isn't installed");
  const own = ownPhoto(item), f = studio.facts(item), plain = /^(solid|textured)$/.test(f.pattern);
  const ownerSet = !!(item.edited || {}).colorHex; // a colour set by hand is never second-guessed
  const input = path.join(dir, "in.jpg");
  await sharp(own).resize({ width: 1024, height: 1024, fit: "inside" }).jpeg({ quality: 92 }).toFile(input);
  const calm = async hex => hex && !ownerSet ? photos.calmColour(hex, own) : hex;
  let best = null, want = await calm(f.colour.hex), wantName = f.colour.name, note = item.fixNote || "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const out = path.join(dir, `out-${attempt}.png`);
    await studio.generate({ input, output: out, ...studio.promptFor({ ...item, colorHex: want || item.colorHex }, note), seed: Math.floor(Math.random() * 1e9) });
    const r = await photos.processPhoto(fs.readFileSync(out), { plain: true });
    const uncoloured = r.cutout, drawn = uncoloured ? await photos.mainColour(uncoloured) : null;
    let cand;
    // First look, then once more after recolouring to the shade the reviewer named. That needs no redraw.
    for (let look = 0; look < 2; look++) {
      let shown = drawn, off = null; r.cutout = uncoloured;
      if (drawn && want) {
        // A small difference from a first estimate isn't worth forcing, unless the model drew it too vivid, its usual mistake.
        const vivid = photos.chroma(drawn) - photos.chroma(photos.hexLab(want)) > 3;
        const slack = ownerSet || look || attempt > 1 || vivid ? 3 : 10;
        off = photos.deltaE(drawn, photos.hexLab(want));
        if (off > slack && off < 45) {
          const m = await photos.matchColour(uncoloured, want, { patterned: !plain });
          if (m.after < m.before) { r.cutout = m.png; off = m.after; shown = await photos.mainColour(m.png); }
        }
      }
      cand = { r: { ...r }, pass: false, score: 0, problems: "", attempt, off: off == null ? null : Math.round(off * 10) / 10 };
      const flat = path.join(dir, `check-${attempt}-${look}.jpg`);
      fs.writeFileSync(flat, r.cutout ? await photos.onBackground(r.cutout) : r.original);
      const c = await compare(studio.CHECK_PROMPT(item, want), [own, flat]);
      if (!c) return { ...cand, problems: "The check didn't run" };
      const okBut = ["type_match", "sleeves_match", "look_match", "undamaged"].every(k => c[k] === true);
      const changes = (Array.isArray(c.changes) ? c.changes : []).filter(x => x && x.part && x.should_be).slice(0, 4)
        .map(x => ({ part: String(x.part).slice(0, 80), now: String(x.now || "wrong").slice(0, 120), should_be: String(x.should_be).slice(0, 120) }));
      // With a colour set by hand, the measurement decides, not the reviewer's eye.
      const colourOk = ownerSet && off != null ? off <= 6 : c.colour_match === true;
      cand.score = Math.max(0, Math.min(10, +c.score || 0));
      cand.problems = String(c.problems || "");
      cand.pass = !!r.cutout && okBut && colourOk && (cand.score >= 7 || (ownerSet && c.colour_match !== true));
      const t = c.true_colour || {}, seen = hexOk(t.hex) ? await calm(t.hex.toLowerCase()) : null;
      // Take the reviewer's more careful reading, unless it's wildly different from the confirmed colour.
      const better = !colourOk && !ownerSet && seen && (!f.colour.hex || photos.deltaE(photos.hexLab(seen), photos.hexLab(f.colour.hex)) < 30);
      if (better) { want = seen; wantName = String(t.name || "").slice(0, 60) || wantName; }
      cand.colour = !colourOk && shown && want ? { now: photos.labHex(shown), nowName: photos.colourName(shown), want, wantName } : null;
      cand.fixNote = correction(drawn, want, wantName, changes, !colourOk);
      if (cand.pass) return cand;
      if (!best || cand.score > best.score) best = cand;
      if (!(better && okBut && shown && photos.deltaE(shown, photos.hexLab(want)) > 3)) break;
    }
    note = cand.fixNote || `It did not match the reference photo. ${cand.problems.slice(0, 200)}`;
  }
  return best;
}

const rebuilding = new Map();
function rebuildItem(key) {
  if (rebuilding.has(key)) return rebuilding.get(key);
  const job = (async () => {
    const item = db[key];
    ownPhoto(item);
    if (!item.confirmed) throw err("not_confirmed", "Check this item's details first");
    if (studio.SLEEVED.includes(item.category) && !studio.facts(item).sleeves) throw err("needs_sleeves", "Choose the sleeve length first");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-"));
    try {
      let style = item.photoStyle === "real" ? "real" : "rebuild", b = null, swapped = false;
      if (style === "real") {
        try { b = await cleanRealPhoto(item, dir); } catch (e) { if (e.code !== "no_cutout") throw e; }
        // The background remover sometimes eats plain fabric and keeps only the print. Rebuild instead, and let the owner decide.
        if (!(b && b.pass) && studio.available()) { b = await rebuildPhoto(item, dir); style = "rebuild"; swapped = true; }
        if (!b) throw err("no_cutout", "Couldn't separate this item from its background");
      }
      else b = await rebuildPhoto(item, dir);
      const rawId = saveAsset(b.r.original, "jpg"), cutId = b.r.cutout ? saveAsset(b.r.cutout, "png") : null;
      const draft = { id: cutId || rawId, rawId, style, swapped, ok: b.pass, score: b.score, problems: String(b.problems || "").slice(0, 200), colourOff: b.off ?? null, colour: b.colour || null, attempts: b.attempt || 1, at: Date.now() };
      const cur = db[key]; if (!cur) { dropAsset(rawId); dropAsset(cutId); return { ok: false }; }
      if (cur.draft) { dropAsset(cur.draft.id); dropAsset(cur.draft.rawId); }
      // If the details were changed while this ran, leave it marked as needing another go.
      const same = ["category", "subtype", "sleeves", "colorHex", "pattern", "photoStyle", "turn", "mirror", "rebuildNote", "confirmed"].every(k => cur[k] === item[k]);
      // Kept so a rebuild by hand starts from what was wrong last time.
      db[key] = { ...cur, draft, rebuilt: same, fixNote: (same && b.fixNote) || null }; persist();
      // Haiku's approval is final: a photo that passes goes straight into the closet. Only rejected ones wait for the owner.
      if (b.pass && same) useDraft(key);
      return { ok: true, passed: b.pass, applied: !db[key].draft, problems: draft.problems };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  })();
  rebuilding.set(key, job); job.finally(() => rebuilding.delete(key)).catch(() => {});
  return job;
}
function useDraft(key) {
  const it = db[key], d = it.draft; if (!d) return;
  db[key] = { ...it, studioId: d.id, studioRawId: d.rawId, studioStyle: d.style, studioCheck: { ok: d.ok, score: d.score, problems: d.problems, at: d.at }, photoSource: "studio", draft: null }; persist();
  for (const a of [it.studioId, it.studioRawId]) if (a !== d.id && a !== d.rawId) dropAsset(a);
}
function dropDraft(key) {
  const d = db[key].draft; if (!d) return;
  db[key] = { ...db[key], draft: null }; persist(); dropAsset(d.id); dropAsset(d.rawId);
}

// Approved photos still waiting from before approval was final.
for (const k of Object.keys(db)) if (k.startsWith(ITEM_PREFIX) && db[k].draft && db[k].draft.ok && db[k].rebuilt) useDraft(k);

/* ---------- jobs over the whole closet: they run here, so closing the page doesn't stop them ---------- */
const shownOwn = i => i.photoSource !== "studio" && i.photoSource !== "online";
const JOBS = {
  scan: { todo: i => i.originalId && i.scanV !== SCAN_V, run: async k => (await scanItem(k)).ok, at: 3 },
  rebuild: { todo: i => i.originalId && i.confirmed && !i.rebuilt, run: async k => (await rebuildItem(k)).passed, at: 1 },
  find: { todo: i => i.category && !(i.onlineMatch && i.onlineMatch.checked) && shownOwn(i), run: async k => (await findOnline(k)).candidates.length > 0, at: 2 },
};
let job = null;
function startJob(kind) {
  if (job && job.running) throw err("busy", "Something is already running");
  const J = JOBS[kind], q = Object.keys(db).filter(k => k.startsWith(ITEM_PREFIX) && J.todo(db[k]));
  const j = job = { kind, id: newId(), total: q.length, done: 0, ok: 0, failed: 0, running: true, stop: false, error: null };
  const worker = async () => {
    while (q.length && !j.stop) {
      const k = q.shift();
      try { if (db[k] && await J.run(k)) j.ok++; }
      catch (e) { console.error(kind, "failed:", e.message || e); j.failed++; if (isFatal(e)) { j.stop = true; j.error = e.code; } }
      j.done++;
    }
  };
  Promise.all(Array.from({ length: J.at }, worker)).then(() => { j.running = false; });
  return j;
}

async function findOnline(key) {
  const item = db[key];
  let own = []; try { own = [ownPhoto(item)]; } catch {}
  const r = await askClaude({ prompt: FIND_PROMPT(item), files: own, web: true });
  const pages = (Array.isArray(r.pages) ? r.pages : []).filter(x => x && /^https?:\/\//.test(x.url)).slice(0, 6);
  const results = await Promise.all(pages.map(pg => photos.pageImages(pg.url).then(x => ({ ...x, pg }), () => null)));
  const candidates = [];
  for (const res of results) {
    if (!res) continue;
    for (const im of res.images.slice(0, 2)) {
      if (candidates.some(c => c.image === im)) continue;
      candidates.push({ image: im, page: res.url, title: String(res.pg.title || res.title || "").slice(0, 120), match: ["exact", "close", "similar"].includes(res.pg.match) ? res.pg.match : "similar" });
    }
  }
  const verified = own.length ? await verifyCandidates(own[0], candidates.slice(0, 6)) : [];
  const match = { at: Date.now(), identified: String(r.identified || "").slice(0, 160), confidence: String(r.confidence || ""), candidates: verified, checked: true };
  if (db[key]) { db[key] = { ...db[key], onlineMatch: match }; persist(); }
  return match;
}

// ---------- Weather (Open-Meteo, free, no key) ----------
const WMO = { 0: "Clear sky", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Foggy", 48: "Foggy", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow", 80: "Rain showers", 81: "Rain showers", 82: "Heavy showers", 95: "Thunderstorms", 96: "Thunderstorms", 99: "Thunderstorms" };
async function weather(city) {
  const g = await (await fetch("https://geocoding-api.open-meteo.com/v1/search?count=1&name=" + encodeURIComponent(city))).json();
  const p = g.results && g.results[0];
  if (!p) throw { code: "not_found", message: "City not found" };
  const u = `https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&current=temperature_2m,relative_humidity_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1`;
  const f = await (await fetch(u)).json();
  return {
    tempC: f.current.temperature_2m, humidity: f.current.relative_humidity_2m,
    high: f.daily.temperature_2m_max[0], low: f.daily.temperature_2m_min[0],
    rainChance: f.daily.precipitation_probability_max[0] ?? 0,
    summary: WMO[f.current.weather_code] || ""
  };
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    // Only this page may change things: other websites can't send this header without permission.
    if (p.startsWith("/api/") && req.method !== "GET") {
      const origin = req.headers.origin;
      if (req.headers["x-wardrobe"] !== "1" || (origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) return fail(res, 403, "forbidden", "Not allowed");
    }
    if (p === "/api/status" && req.method === "GET") return send(res, 200, { claude: claudeReady, cleanup: photos.available(), studio: studio.available() && photos.available() });
    if (p === "/api/state" && req.method === "GET") return send(res, 200, { docs: db, hasKey: claudeReady, job });

    if (p === "/api/db" && req.method === "POST") {
      const { op, path: dp, data } = await readBody(req);
      if (!validPath(dp)) return fail(res, 400, "invalid_request", "bad path");
      if (op === "add") { const id = newId(); db[dp + "/" + id] = data || {}; persist(); return send(res, 200, { id }); }
      if (op === "set") { db[dp] = data || {}; persist(); return send(res, 200, { ok: true }); }
      if (op === "update") { if (!db[dp]) return fail(res, 404, "not_found", "no such doc"); db[dp] = { ...db[dp], ...data }; persist(); return send(res, 200, { ok: true }); }
      if (op === "delete") { delete db[dp]; persist(); return send(res, 200, { ok: true }); }
      return fail(res, 400, "invalid_request", "bad op");
    }

    if (p === "/api/assets" && req.method === "POST") {
      const { dataUrl } = await readBody(req);
      const m = String(dataUrl || "").match(/^data:image\/(jpeg|png|webp);base64,(.+)$/);
      if (!m) return fail(res, 400, "invalid_request", "bad image");
      const id = newId() + (m[1] === "jpeg" ? ".jpg" : "." + m[1]);
      fs.writeFileSync(path.join(ASSETS, id), Buffer.from(m[2], "base64"));
      return send(res, 200, { id, url: "/assets/" + id });
    }
    if (p === "/api/assets/delete" && req.method === "POST") {
      const { id } = await readBody(req);
      if (/^[a-f0-9]+\.(jpg|png|webp)$/.test(id || "")) fs.rmSync(path.join(ASSETS, id), { force: true });
      return send(res, 200, { deleted: true });
    }
    if (p.startsWith("/assets/")) {
      const id = p.slice(8);
      if (!/^[a-f0-9]+\.(jpg|png|webp)$/.test(id)) return fail(res, 404, "not_found", "");
      const file = path.join(ASSETS, id);
      if (!fs.existsSync(file)) return fail(res, 404, "not_found", "");
      res.writeHead(200, { "Content-Type": TYPES[path.extname(id)], "Cache-Control": "max-age=31536000, immutable" });
      return fs.createReadStream(file).pipe(res);
    }

    if (p === "/api/auto" && req.method === "GET") return send(res, 200, { state: Object.entries(db).filter(([k, v]) => k.startsWith(ITEM_PREFIX) && v.auto).map(([k, v]) => [k.split("/").pop(), v.auto.step, Array.isArray(v.auto.made) ? v.auto.made.length : 0, v.auto.wait || ""].join()).sort().join("|") });
    if (p === "/api/auto" && req.method === "POST") { const { itemId } = await readBody(req); return itemDoc(itemId) && autos.add(itemId) ? send(res, 200, { ok: true }) : fail(res, 404, "not_found", "no such item"); }
    if (p === "/api/job" && req.method === "GET") return send(res, 200, { job });
    if (p === "/api/job" && req.method === "POST") {
      const { kind, stop } = await readBody(req);
      if (stop) { if (job) job.stop = true; return send(res, 200, { job }); }
      if (!Object.hasOwn(JOBS, kind || "")) return fail(res, 400, "invalid_request", "bad job");
      try { return send(res, 200, { job: startJob(kind) }); } catch (e) { return fail(res, 409, e.code, e.message); }
    }
    const photoOps = {
      "/api/photo/scan": key => scanItem(key),
      "/api/photo/rebuild": key => rebuildItem(key),
      "/api/photo/turn": async (key, b) => { await setTurn(key, +b.turn || 0, b.mirror); db[key] = { ...db[key], edited: { ...db[key].edited, turn: true } }; persist(); return { item: db[key] }; },
      "/api/photo/draft": async (key, b) => { b.use ? useDraft(key) : dropDraft(key); return { ok: true }; },
    };
    if (Object.hasOwn(photoOps, p) && req.method === "POST") {
      const b = await readBody(req), key = itemDoc(b.itemId);
      if (!key) return fail(res, 404, "not_found", "no such item");
      try { return send(res, 200, await photoOps[p](key, b)); }
      catch (e) {
        console.error(p, "failed:", e.message || e);
        const http = { rate_limited: 429, not_confirmed: 409, needs_sleeves: 409, no_studio: 501, no_cleanup: 501, not_found: 404 }[e.code] || 500;
        return fail(res, http, e.code || "photo_failed", e.message);
      }
    }
    if (p === "/api/photo/find" && req.method === "POST") {
      const { itemId } = await readBody(req);
      const key = itemDoc(itemId); if (!key) return fail(res, 404, "not_found", "no such item");
      try { return send(res, 200, await findOnline(key)); }
      catch (e) { return fail(res, e.code === "rate_limited" ? 429 : 502, e.code || "upstream_error", e.message); }
    }
    if (p === "/api/photo/use-online" && req.method === "POST") {
      const { itemId, imageUrl, pageUrl, title } = await readBody(req);
      const key = itemDoc(itemId); if (!key) return fail(res, 404, "not_found", "no such item");
      let buf;
      try { buf = await photos.downloadImage(String(imageUrl || "")); }
      catch (e) { return fail(res, 502, "download_failed", "Couldn't download that photo: " + e.message); }
      try {
        const r = await storeProcessed(buf), prev = db[key] || {};
        db[key] = { ...prev, onlineOriginalId: r.originalId, onlineCutoutId: r.cutoutId, onlineAspect: r.aspect, photoSource: "online",
          onlineSource: /^https?:\/\//.test(pageUrl || "") ? String(pageUrl).slice(0, 500) : null, onlineTitle: String(title || "").slice(0, 120) };
        persist();
        for (const a of [prev.onlineOriginalId, prev.onlineCutoutId]) if (a) dropAsset(a);
        return send(res, 200, { ok: true, ...r });
      } catch (e) { return fail(res, e.code === "no_cleanup" ? 501 : 500, e.code || "process_failed", e.message); }
    }

    if (p === "/api/claude" && req.method === "POST") {
      const body = await readBody(req);
      try { return send(res, 200, { value: await askClaude(body) }); }
      catch (e) { return fail(res, e.code === "rate_limited" ? 429 : 502, e.code || "upstream_error", e.message); }
    }

    if (p === "/api/weather" && req.method === "GET") {
      try { return send(res, 200, await weather(url.searchParams.get("city") || "")); }
      catch (e) { return fail(res, 502, e.code || "upstream_error", e.message || "weather failed"); }
    }

    // static
    const file = path.join(ROOT, "public", p === "/" ? "index.html" : path.normalize(p).replace(/^(\.\.[\/\\])+/, ""));
    if (file.startsWith(path.join(ROOT, "public")) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
      return fs.createReadStream(file).pipe(res);
    }
    fail(res, 404, "not_found", "Not found");
  } catch (e) {
    console.error(e);
    fail(res, 500, "upstream_error", "Server error");
  }
});

// Live updates: when the app's own code changes on disk, restart cleanly (the login service starts it again).
// Pages update on the next reload without a restart; new packages are installed automatically.
let bot = null, autos = null;
function busyNow() { return !!(bot && bot.busy()) || rebuilding.size > 0 || scanning.size > 0 || !!(job && job.running); }
function restartWhenIdle(reason) {
  if (busyNow()) return setTimeout(() => restartWhenIdle(reason), 5000);
  console.log(`  ${reason}, restarting...`);
  setTimeout(() => process.exit(0), 300);
}
let changeTimer = null;
for (const f of ["server.js", "photos.js", "studio.js", "studio.py", "shop.js", "stylist.js", "draw.js", "telegram.js", "auto.js", "cutout.js", "package.json"]) {
  try { fs.watch(path.join(ROOT, f), () => { clearTimeout(changeTimer); changeTimer = setTimeout(() => restartWhenIdle("App updated"), 1500); }); } catch {}
}
(function installPackagesIfChanged() {
  try {
    const hash = crypto.createHash("sha1").update(fs.readFileSync(path.join(ROOT, "package.json"))).digest("hex");
    let have = ""; try { have = fs.readFileSync(path.join(ROOT, ".deps"), "utf8").trim(); } catch {}
    if (hash === have) return;
    const npm = path.join(path.dirname(process.execPath), "npm");
    if (!fs.existsSync(npm)) return;
    console.log("  Installing updated packages...");
    const child = spawn(npm, ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: ROOT, env: { ...process.env, PATH: path.dirname(process.execPath) + ":" + process.env.PATH }, stdio: "ignore" });
    child.on("close", code => { if (code === 0) { fs.writeFileSync(path.join(ROOT, ".deps"), hash); restartWhenIdle("Packages updated"); } });
  } catch (e) { console.error("package check failed:", e.message); }
})();

server.listen(PORT, "127.0.0.1", () => {
  const token = process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_BOT_TOKEN; // kept away from the programs this server starts
  autos = auto.start({ getDb: () => db, persist, scanItem, rebuildItem, useDraft, saveAsset, assetFile: assetPath, ask: askClaude, isFatal });
  if (token) bot = telegram.start({ token, data: DATA, getDb: () => db, persist, ask: askClaude, assetFile: assetPath });
  console.log(`\n  Wardrobe is running at http://localhost:${PORT}\n`);
  console.log(studio.available() ? "  Photo studio: on\n" : "  Photo studio: off. Run install.sh again.\n");
  console.log(photos.available() ? "  Photo cleanup: on\n" : "  Photo cleanup: off (" + (photos.loadError() && photos.loadError().message) + "). Run install.sh again.\n");
});
