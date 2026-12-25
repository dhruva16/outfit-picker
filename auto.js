// After an upload everything happens by itself: read the photo, make the clean picture, then draw outfits with it
// and add them to Rendered outfits. Progress is kept on the item (auto), so a restart carries on where it stopped.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const shop = require("./shop");
const draw = require("./draw");
const studio = require("./studio");

const ITEMS = "data/users/local/items/", LOOKS = "data/users/local/looks/", HOW_MANY = +process.env.AUTO_OUTFITS || 8, TO_BUY = 2;
const active = i => !!(i && i.auto && ["read", "photo", "outfits"].includes(i.auto.step));

// The outfits to draw: good looking, half with a jacket where that suits, and as varied as possible
function plan(db, id) {
  const piece = db[ITEMS + id], w = shop.wardrobe(db), rate = shop.scorer(db), me = { ...piece, id, colors: shop.colours(piece) };
  if (!["top", "bottom", "outerwear", "shoes"].includes(piece.category)) return [];
  const of = c => c === piece.category ? [me] : [...w.owned, ...w.planned].filter(i => i.category === c), all = [];
  for (const top of of("top")) for (const bottom of of("bottom")) {
    const shorts = shop.kind(bottom) === "shorts"; if (shorts && (top.warmth > 2 || top.sleeves === "long")) continue;
    for (const outer of piece.category === "outerwear" ? [me] : [null, ...of("outerwear")]) {
      if (outer && (shorts || shop.isShirt(top))) continue; // jackets go over tees and knits
      const best = of("shoes").map(shoes => { const set = [outer, top, bottom, shoes].filter(Boolean); return { set, outer, top, bottom, shoes, score: rate(set) }; }).sort((a, b) => b.score - a.score);
      if (best[0]) all.push(best[0]);
    }
  }
  const out = [], times = f => out.filter(f).length, planned = o => o.set.some(i => i.planned);
  while (out.length < HOW_MANY) {
    const value = o => o.score - (o.bottom === me ? 0 : .5 * times(x => x.bottom.id === o.bottom.id)) - (o.top === me ? 0 : .9 * times(x => x.top.id === o.top.id))
      - (o.outer === me ? 0 : o.outer ? .35 * times(x => x.outer && x.outer.id === o.outer.id) + .25 * times(x => x.outer) : .3 * times(x => !x.outer));
    const next = all.filter(o => !out.includes(o) && (o.score >= 2.4 || out.length < 3) && !(planned(o) && times(planned) >= TO_BUY)).sort((a, b) => value(b) - value(a))[0];
    if (!next) break; out.push(next);
  }
  return out.map(o => o.set.map(i => i.id));
}

const WORDS = i => `The image shows ${i.name} (${i.subtype || i.category}; ${(i.colors || []).join(", ")}). ${i.description || ""}
1. "words": one phrase describing exactly this garment for an image model that will draw a man wearing it. Start with "the". Give the colour in plain words (how light, how muted), the material, collar or neckline, sleeve length, and each stripe, block or print with its place. At most 45 words.
2. "short": what a friend would call it, 2 or 3 words, colour or print first, such as "Tommy tee", "Maroon stripe shirt", "black cargos". No brand unless it's printed large.
Reply with only JSON: {"words": "...", "short": "..."}`;
const SLEEVES = i => `The image shows a ${i.subtype || "top"} someone owns. The ends of its sleeves are folded away or hidden. From the visible cuffs, the folds, the thickness of the fabric and the kind of garment, which is most likely? Reply with only JSON: {"sleeves": "long" | "short" | "sleeveless"}`;

function start({ getDb, persist, scanItem, rebuildItem, useDraft, saveAsset, assetFile, ask, isFatal }) {
  let running = false, timer = null;
  const get = k => getDb()[k], put = (k, patch) => { const db = getDb(); if (!db[k]) return; db[k] = { ...db[k], ...patch }; persist(); }, step = (k, a) => { const i = get(k); if (i) put(k, { auto: { ...i.auto, wait: null, ...a } }); };
  const own = i => assetFile(i.uprightId || i.originalId), clean = i => [i.photoSource === "studio" && i.studioId, i.draft && i.draft.id, i.studioId].filter(Boolean).map(assetFile).find(f => fs.existsSync(f)) || own(i);

  async function read(k) {
    if (get(k).scanV !== 3) await scanItem(k);
    const i = get(k); if (!i) return; if (!i.category) throw new Error("Claude couldn't tell what this is");
    const patch = { confirmed: true };
    if (studio.SLEEVED.includes(i.category) && !studio.facts(i).sleeves) {
      const r = await ask({ prompt: SLEEVES(i), files: [own(i)], model: "opus" });
      patch.sleeves = ["long", "short", "sleeveless"].includes(r.sleeves) ? r.sleeves : "short"; patch.sleevesGuessed = true;
    }
    put(k, patch); step(k, { step: "photo" });
  }
  async function photo(k) {
    const i0 = get(k);
    if (!get(k).rebuilt) {
      // The owner doesn't want to be asked: a near match is used as it is. A worse one is redrawn once with what was wrong,
      // and only a really poor picture still waits in Review.
      const near = min => { const i = get(k), d = i && i.draft; if (d && (d.score >= min || d.ok)) useDraft(k); return !!i && !i.draft; };
      await rebuildItem(k); if (!get(k)) return;
      if (!near(6) && !i0.auto.again) { step(k, { again: true }); put(k, { photoStyle: "rebuild" }); await rebuildItem(k); near(5); }
    }
    let i = get(k); if (!i) return;
    if (!i.words || !i.short) { const r = await ask({ prompt: WORDS(i), files: [clean(i)], model: "opus" }); put(k, { words: String(r.words || "the " + i.name).slice(0, 400), short: String(r.short || i.name).slice(0, 40) }); }
    step(k, { step: "outfits", plan: plan(getDb(), k.slice(ITEMS.length)), made: [], held: 0 });
  }
  async function cut(file) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cut-")), out = path.join(dir, "cut.webp");
    try { await new Promise((ok, no) => execFile(process.execPath, [path.join(__dirname, "cutout.js"), file, out], { cwd: __dirname, timeout: 180000 }, e => e ? no(e) : ok())); return fs.readFileSync(out); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  async function outfit(k, n, ids) {
    const id = k.slice(ITEMS.length), db = getDb(), w = shop.wardrobe(db), all = [...w.own, ...w.owned, ...w.planned], set = ids.map(x => all.find(i => i.id === x)).filter(Boolean).map(i => ({ ...i, key: i.tagged ? i.id.slice(0, 6) : i.id }));
    if (set.length < ids.length) return "gone";
    const lid = `n-${id.slice(0, 6)}-${n + 1}`; if (db[LOOKS + lid]) return "made";
    let result = "held", failed = null;
    await draw.drawAll({ sets: [{ label: lid, set }], seen: [], ask, assetFile, strict: true, tries: 3, failed: async (o, e) => { failed = e; },
      done: async (o, file, wrong, checked) => {
        if (wrong) return console.log("  Outfit held back:", lid, wrong);
        const image = saveAsset(fs.readFileSync(file), "jpg"), cutId = saveAsset(await cut(file), "webp"), of = c => set.find(i => i.category === c), outer = of("outerwear"), top = of("top"), bottom = of("bottom"), k2 = shop.kind(bottom), buys = new Set(shop.looksBuy(getDb()));
        const names = [top, outer, bottom].filter(Boolean).map(i => draw.shortName(i)), print = top.pattern !== "solid" && shop.kind(top) === "tee";
        getDb()[LOOKS + lid] = { name: names.map((x, j) => j ? x[0].toLowerCase() + x.slice(1) : x[0].toUpperCase() + x.slice(1)).join(", "), group: k2 === "shorts" ? "Beach" : /cargos|jeans/.test(k2) && (print || /^black/i.test(top.name)) ? "Clubbing" : "Going out",
          jacket: !!outer, order: 5000 + n, image, cut: cutId, itemIds: set.filter(i => i.tagged).map(i => i.id), buy: set.filter(i => !i.tagged && buys.has(i.name)).map(i => i.name), other: set.filter(i => !i.tagged && !buys.has(i.name)).map(i => i.name),
          tip: outer && /suede/i.test(outer.name) ? "Keep the suede for dry nights." : outer && /puffer/i.test(outer.name) ? "Add a thermal underneath." : "", from: id, check: checked ? { v: 2, by: "sonnet", ok: true, image, tries: 0, problem: "", slight: [], at: Date.now() } : undefined };
        persist(); result = "made";
      } });
    if (failed) throw failed; return result;
  }
  async function outfits(k) {
    if (!draw.available()) throw new Error("Outfits can't be drawn on this Mac yet");
    const todo = get(k).auto.plan.map((ids, n) => [ids, n]).filter(([, n]) => !get(k).auto.made.includes(n)); let stop = null;
    const worker = async () => { while (todo.length && !stop && get(k)) { const [ids, n] = todo.shift(); // two at a time: one is checked while the next is drawn
      try { const r = await outfit(k, n, ids), a = (get(k) || {}).auto; if (a) step(k, { made: [...a.made, n], held: a.held + (r === "made" ? 0 : 1) }); }
      catch (e) { if (isFatal(e)) stop = e; else { console.error("  Outfit failed:", e.message || e); const a = (get(k) || {}).auto; if (a) step(k, { made: [...a.made, n], held: a.held + 1 }); } } } };
    await Promise.all([worker(), worker()]); if (stop) throw stop;
    const a = (get(k) || {}).auto; if (a) put(k, { auto: { step: "done", made: a.made.length - a.held, at: Date.now() } });
  }
  async function run() {
    if (running) return; running = true; clearTimeout(timer);
    try {
      for (;;) {
        const k = Object.keys(getDb()).filter(k => k.startsWith(ITEMS) && active(get(k))).sort((a, b) => get(a).createdAt - get(b).createdAt)[0]; if (!k) break;
        const was = get(k).auto.step;
        try { await { read, photo, outfits }[was](k); }
        catch (e) {
          console.error("  Automatic", was, "stopped:", e.message || e.code || e);
          if (isFatal(e)) { step(k, { wait: e.code }); timer = setTimeout(run, 20 * 60000); return; } // usage limit or signed out: try again later
          const tries = ((get(k) || {}).auto || {}).tries || 0; step(k, tries < 2 ? { tries: tries + 1 } : { step: "failed", at_step: was, error: String(e.message || e.code || "").slice(0, 160) });
        }
      }
    } finally { running = false; }
  }
  setTimeout(run, 3000); // carry on after a restart
  return { add(id) { const k = ITEMS + id, i = get(k); if (!i) return false; if (!active(i)) put(k, { auto: { step: i.confirmed ? "photo" : "read", at: Date.now() } }); run(); return true; }, active };
}
module.exports = { start, plan, active };
