// The Telegram bot: send a photo from a shop, get "it's on your list" or a score out of 5.
// It asks Telegram for new messages, so nothing on this Mac is open to the internet. Only the paired chat gets answers.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const shop = require("./shop");

function start({ token, data, getDb, persist, ask, assetFile }) {
  const API = process.env.TELEGRAM_API || "https://api.telegram.org", FILE = path.join(data, "telegram.json");
  let state = {}; try { state = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch {}
  const save = () => fs.writeFileSync(FILE, JSON.stringify(state), { mode: 0o600 });
  if (!state.chat && !state.code) { state.code = crypto.randomBytes(9).toString("hex"); save(); }
  const clean = e => String((e && e.message) || e).split(token).join("[token]").slice(0, 200), wait = ms => new Promise(r => setTimeout(r, ms));
  let working = 0, line = Promise.resolve();

  async function call(method, body, ms = 30000) {
    const form = body instanceof FormData;
    const res = await fetch(`${API}/bot${token}/${method}`, { method: "POST", headers: form ? undefined : { "Content-Type": "application/json" }, body: form ? body : JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
    const j = await res.json(); if (!j.ok) throw Object.assign(new Error(j.description || "Telegram error"), { status: j.error_code }); return j.result;
  }
  const say = (chat, text, buttons) => call("sendMessage", { chat_id: chat, text, ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) });
  const HELP = "Send me a photo of anything you see in a shop.\n\n• If it's on your shopping list, I'll tell you to buy it.\n• If not, I'll try it with your clothes and score it out of 5.\n\nYou can add a question to the photo. Send /list to see your shopping list.";
  const REASON = { rate_limited: "Claude has reached its usage limit for now. Send the photo again later.", no_claude: "Claude is signed out on your Mac, so I can't look at photos right now." };

  async function photo(chat, fileId, caption) {
    const typing = setInterval(() => call("sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {}), 4500);
    call("sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {});
    try {
      const f = await call("getFile", { file_id: fileId }), res = await fetch(`${API}/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error("photo download failed");
      const out = await shop.judge({ db: getDb(), photo: Buffer.from(await res.arrayBuffer()), caption, ask, assetFile });
      const buttons = out.want ? [[{ text: "I bought it", callback_data: "bought:" + out.want.id }]] : null;
      if (out.image) { const form = new FormData(); form.append("chat_id", String(chat)); form.append("caption", out.text); form.append("photo", new Blob([out.image], { type: "image/jpeg" }), "outfits.jpg"); await call("sendPhoto", form, 60000); }
      else await say(chat, out.text, buttons);
    } catch (e) { console.error("  Telegram photo:", clean(e)); await say(chat, REASON[e.code] || "Something went wrong with that photo. Send it again.").catch(() => {}); }
    finally { clearInterval(typing); }
  }
  async function tap(q) {
    const [what, id] = String(q.data || "").split(":"), x = ["bought", "undo"].includes(what) && /^[a-z0-9-]+$/.test(id || "") ? shop.setBought(getDb(), id, what === "bought") : null;
    if (x) { persist(); await call("editMessageReplyMarkup", { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[what === "bought" ? { text: "Bought ✓ Tap to undo", callback_data: "undo:" + id } : { text: "I bought it", callback_data: "bought:" + id }]] } }).catch(() => {}); }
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
    if (pic) { working++; line = line.then(() => photo(chat.id, pic.file_id, m.caption)).catch(() => {}).finally(() => working--); return; } // one at a time
    if (/^\/list\b|\blist\b/i.test(m.text || "")) return say(chat.id, shop.listText(getDb()));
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
