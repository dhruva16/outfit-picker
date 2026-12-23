// The Telegram bot: ask Opus anything about the wardrobe, send a photo from a shop, get rendered outfits, or have new ones drawn.
// It asks Telegram for new messages, so nothing on this Mac is open to the internet. Only the paired chat gets answers.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const sharp = require("sharp");
const shop = require("./shop");
const stylist = require("./stylist");
const draw = require("./draw");

function start({ token, data, getDb, persist, ask, assetFile }) {
  const API = process.env.TELEGRAM_API || "https://api.telegram.org", FILE = path.join(data, "telegram.json");
  let state = {}; try { state = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch {}
  const save = () => fs.writeFileSync(FILE, JSON.stringify(state), { mode: 0o600 });
  if (!state.chat && !state.code) { state.code = crypto.randomBytes(9).toString("hex"); save(); }
  const clean = e => String((e && e.message) || e).split(token).join("[token]").slice(0, 200), wait = ms => new Promise(r => setTimeout(r, ms));
  let working = 0, drawing = 0, line = Promise.resolve();

  async function call(method, body, ms = 30000) {
    const form = body instanceof FormData;
    const res = await fetch(`${API}/bot${token}/${method}`, { method: "POST", headers: form ? undefined : { "Content-Type": "application/json" }, body: form ? body : JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
    const j = await res.json(); if (!j.ok) throw Object.assign(new Error(j.description || "Telegram error"), { status: j.error_code }); return j.result;
  }
  const say = (chat, text, buttons) => call("sendMessage", { chat_id: chat, text, ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) });
  const HELP = "Ask me anything about your clothes. I look through your wardrobe before I answer.\n\n• \"Give me some outfits with the jeans\"\n• \"Add the suede jacket to that one\"\n• \"What should I wear to the pub?\"\n\nIn a shop, send a photo. I'll say if it's on your shopping list, or score it out of 5 with your clothes. Then tap Draw 3 outfits to see it on you.\n\n/list shows your shopping list.";
  const REASON = { rate_limited: "Claude has reached its usage limit for now. Send the photo again later.", no_claude: "Claude is signed out on your Mac, so I can't look at photos right now." };

  // What was said, photographed and sent lately, so "add a jacket to that one" makes sense
  const MEMORY = path.join(data, "telegram-chat.json"), SHOTS = path.join(data, "shop-photos");
  let mem = { turns: [], seen: [], shown: [], about: null }; try { mem = { ...mem, ...JSON.parse(fs.readFileSync(MEMORY, "utf8")) }; } catch {}
  const remember = () => fs.writeFileSync(MEMORY, JSON.stringify(mem), { mode: 0o600 });
  const said = (me, text) => { mem.turns = [...mem.turns, { me, text: String(text).replace(/\s+/g, " ").slice(0, 1200) }].slice(-40); remember(); };
  const seenNow = () => mem.seen.map(s => ({ ...s, photo: path.join(SHOTS, s.id + ".jpg") })).filter(s => fs.existsSync(s.photo));

  async function sendPicture(chat, file, caption, buttons) {
    const form = new FormData(); form.append("chat_id", String(chat)); form.append("caption", caption.slice(0, 1020)); if (buttons) form.append("reply_markup", JSON.stringify({ inline_keyboard: buttons }));
    form.append("photo", new Blob([Buffer.isBuffer(file) ? file : await sharp(file).jpeg({ quality: 92 }).toBuffer()], { type: "image/jpeg" }), "outfit.jpg"); return call("sendPhoto", form, 60000);
  }
  const rated = set => { const rate = shop.scorer(getDb()), l = { score: rate(set), why: rate.why(set) }; return l.score > -5 ? "\nLooks " + stylist.rating(l) : ""; };
  const names = set => set.map(i => stylist.tidy(i.name) + (i.isNew ? " (from the shop)" : i.planned ? " (to buy)" : "")).join(", ");
  const showed = (what, set) => { mem.shown = [...mem.shown, { what, keys: set.map(i => i.key) }].slice(-8); remember(); };
  async function typing(chat, work) {
    const on = () => call("sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {}), t = setInterval(on, 4500); on();
    try { return await work(); } finally { clearInterval(t); }
  }

  // Drawing takes minutes, so it runs beside the chat. Each picture is sent as soon as it's finished.
  function drawSets(chat, sets) {
    if (!sets.length) return say(chat, "I couldn't work out an outfit to draw. Tell me the top and the trousers.");
    if (!draw.available()) return say(chat, "I can't draw right now. The photo studio isn't set up on your Mac.");
    if (drawing + sets.length > 6) return say(chat, "I'm still drawing your last outfits. Ask again when they've arrived.");
    working++; drawing += sets.length; const one = sets.length === 1;
    (async () => {
      await say(chat, `Drawing ${one ? "it" : sets.length + " outfits"} now. ${one ? "It takes a couple of minutes." : "I'll send each one as soon as it's ready."}`);
      await draw.drawAll({ sets, seen: seenNow(), ask, assetFile,
        done: async (o, file, note) => { await sendPicture(chat, file, `${o.label}\n${names(o.set)}${rated(o.set)}${note ? "\n\n" + note : ""}`); showed(o.label, o.set); },
        failed: async (o, e) => { console.error("  Telegram drawing:", clean(e)); await say(chat, `"${o.label}" didn't work out. Ask me to draw it again.`).catch(() => {}); } });
    })().catch(e => console.error("  Telegram drawing:", clean(e))).finally(() => { working--; drawing -= sets.length; });
  }

  async function photo(chat, m, fileId) {
    try {
      const out = await typing(chat, async () => {
        const f = await call("getFile", { file_id: fileId }), res = await fetch(`${API}/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error("photo download failed");
        const buf = Buffer.from(await res.arrayBuffer()), out = await shop.judge({ db: getDb(), photo: buf, caption: m.caption, ask, assetFile }), piece = out.result.piece;
        if (piece) { // kept so it can be asked about and drawn later, the newest ten
          const id = "p" + crypto.randomBytes(3).toString("hex"), r = out.read, box = (Array.isArray(r.box) ? r.box : []).map(Number), ok = box.length === 4 && box.every(x => x >= 0 && x <= 1) && box[2] - box[0] > .08 && box[3] - box[1] > .08;
          fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 }); await sharp(buf).rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 90 }).toFile(path.join(SHOTS, id + ".jpg"));
          mem.seen.push({ id, msg: m.message_id, piece, box: ok ? box : null, score: out.result.score, listed: out.result.kind === "list", twin: out.result.twin || null, words: String(r.draw_words || "the " + piece.name).slice(0, 300), verdict: out.text });
          mem.about = id;
          for (const old of mem.seen.splice(0, Math.max(0, mem.seen.length - 10))) fs.rmSync(path.join(SHOTS, old.id + ".jpg"), { force: true });
          out.id = id; out.drawable = /^(top|bottom|outerwear|shoes)$/.test(piece.category) && !/underwear|boxer|brief|swim/i.test(piece.subtype + piece.name);
        }
        return out;
      });
      const buttons = [out.want && [{ text: "I bought it", callback_data: "bought:" + out.want.id }], out.drawable && [{ text: "Draw 3 outfits", callback_data: "draw:" + out.id }]].filter(Boolean);
      said(false, `[sent a photo of ${out.result.piece ? out.result.piece.name : "something"}] ${m.caption || ""}`); said(true, out.text);
      // Telegram allows 1024 letters under a picture: a longer answer goes in its own message
      const long = out.text.length > 1000; if (out.image) await sendPicture(chat, out.image, long ? `Best outfits with it: ${stylist.tidy(out.result.piece.name)}` : out.text, long || !buttons.length ? null : buttons);
      if (!out.image || long) await say(chat, out.text, buttons.length ? buttons : null);
      if (out.drawable && out.read.wants_drawing === true) await drawTrio(chat, out.id);
    } catch (e) { console.error("  Telegram photo:", clean(e)); await say(chat, REASON[e.code] || "Something went wrong with that photo. Send it again.").catch(() => {}); }
  }
  async function drawTrio(chat, id) {
    const piece = stylist.pieces(getDb(), seenNow()).get(id); if (!piece || !piece.isNew) return say(chat, "I don't have that photo any more. Send it again.");
    return drawSets(chat, shop.trio(getDb(), piece));
  }
  async function chatWith(chat, m) {
    try {
      const re = m.reply_to_message, seen = seenNow(), about = (re && seen.find(s => s.msg === re.message_id)) || seen.find(s => s.id === mem.about);
      const r = await typing(chat, () => stylist.answer({ db: getDb(), ask, text: m.text.slice(0, 1000), seen, shown: mem.shown, turns: mem.turns, about: about ? about.id : mem.about, photo: about && about.photo, replyTo: re && String(re.caption || re.text || (about ? "their photo of " + about.piece.name : "")).replace(/\s+/g, " ").slice(0, 300) }));
      mem.about = r.about; said(false, m.text); if (r.reply) { said(true, r.reply); await say(chat, r.reply); }
      for (const l of r.show) { const f = assetFile(l.image); if (!fs.existsSync(f)) continue; await sendPicture(chat, f, `${l.name}\n${[names(l.set), ...l.extra.map(n => n + " (not yours yet)")].join(", ")}${rated(l.set)}${l.tip ? "\n\n" + l.tip : ""}`); showed(l.name, l.set); }
      if (r.draw.length) await drawSets(chat, r.draw);
      else if (!r.reply && !r.show.length) await say(chat, "I didn't get that. Ask it another way.");
    } catch (e) { console.error("  Telegram chat:", clean(e)); await say(chat, REASON[e.code] || "Something went wrong. Ask me again.").catch(() => {}); }
  }
  async function tap(q) {
    const [what, id] = String(q.data || "").split(":");
    if (what === "draw") { await call("answerCallbackQuery", { callback_query_id: q.id }); return drawTrio(q.message.chat.id, id); }
    const x = ["bought", "undo"].includes(what) && /^[a-z0-9-]+$/.test(id || "") ? shop.setBought(getDb(), id, what === "bought") : null;
    if (x) { persist(); await call("editMessageReplyMarkup", { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [...((q.message.reply_markup || {}).inline_keyboard || []).filter(r => /^draw:/.test(r[0].callback_data || "")), [what === "bought" ? { text: "Bought ✓ Tap to undo", callback_data: "undo:" + id } : { text: "I bought it", callback_data: "bought:" + id }]] } }).catch(() => {}); }
    await call("answerCallbackQuery", { callback_query_id: q.id, text: !x ? "That's no longer on your list" : what === "undo" ? "Back on your list" : x.left ? `Ticked off. ${x.left} more to get` : "Ticked off your list" });
  }
  async function handle(u) {
    const q = u.callback_query, m = u.message, chat = (q ? q.message && q.message.chat : m && m.chat) || {}, from = (q || m || {}).from || {};
    if (chat.type !== "private") return;
    if (!state.chat) { // pairing: only the link made on this Mac works, once
      const code = String((m && m.text) || "").match(/^\/start (\w+)$/);
      if (code && code[1] === state.code) { state = { chat: chat.id, user: from.id, offset: state.offset }; save(); console.log("  Telegram: paired"); await say(chat.id, "Connected to your Outfit Picker.\n\n" + HELP); }
      return;
    }
    if (chat.id !== state.chat || from.id !== state.user) return;
    if (q) return tap(q);
    const pic = m.photo ? m.photo[m.photo.length - 1] : m.document && /^image\/(jpeg|png|webp)$/.test(m.document.mime_type || "") ? m.document : null;
    const inLine = work => { working++; line = line.then(work).catch(() => {}).finally(() => working--); }; // one answer at a time
    if (pic) return inLine(() => photo(chat.id, m, pic.file_id));
    if (/^\/list\b/i.test(m.text || "")) return say(chat.id, shop.listText(getDb()));
    if (m.text && !m.text.startsWith("/")) return inLine(() => chatWith(chat.id, m));
    return say(chat.id, HELP);
  }
  (async () => {
    let told = false;
    for (;;) {
      try {
        const ups = await call("getUpdates", { offset: state.offset || 0, timeout: 50, allowed_updates: ["message", "callback_query"] }, 65000);
        if (!told) { told = true; console.log("  Telegram: on" + (state.chat ? "" : ", waiting to be paired")); }
        for (const u of ups) { state.offset = u.update_id + 1; save(); await handle(u).catch(e => console.error("  Telegram message:", clean(e))); }
      } catch (e) {
        if (e.status === 401 || e.status === 404) { console.error("  Telegram: the token doesn't work. Run telegram-setup.sh again."); return; }
        if (e.name !== "TimeoutError") { console.error("  Telegram:", clean(e)); await wait(e.status === 409 ? 30000 : 5000); }
      }
    }
  })();
  return { busy: () => working > 0 };
}
module.exports = { start };
