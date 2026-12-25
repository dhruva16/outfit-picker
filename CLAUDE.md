# Outfit Picker

A local wardrobe app: Node server with no framework, one HTML page, `claude -p` for AI calls, and a local image model.

## Where it runs

- This folder is the source. The running copy is `~/.outfit-picker` (port 3000, launchd service `com.outfitpicker.server`).
- To deploy, copy `server.js photos.js studio.js studio.py shop.js stylist.js draw.js telegram.js auto.js cutout.js package.json` to `~/.outfit-picker/` and `public/index.html` to `~/.outfit-picker/public/`. The server restarts itself once it's idle. `install.sh` does a full install.
- The closet (`data/db.json`) and photos (`data/assets/`) exist only in `~/.outfit-picker/data`. They are personal: never commit them. Back up `db.json` before changing data.
- Node may not be on PATH. Use `~/.outfit-picker/node/bin/node`.
- To test safely, copy the app and its `data` to a temp folder, link `node_modules` and `py`, and run it with another `PORT` and the service's `CLAUDE_BIN`, `PATH` and `CLAUDE_CONFIG_DIR`.

## Claude accounts

`runClaude` uses `~/.claude-account2` (Claude 2). Only if that is signed out does it use `~/.claude` (Claude 1), with `--setting-sources "" --strict-mcp-config` so personal instructions, hooks and connectors stay out of the app's prompts. Usage limits never trigger the switch.

## After an upload (auto.js)

Everything runs by itself, without asking the owner (they asked for this). `auto` on the item holds the progress: `read` (scan, details accepted, hidden sleeves judged by Opus and marked `sleevesGuessed`), `photo` (rebuild; a near match, score 6 or more, is used without asking; a worse one is redrawn once and then used from 5, and only below that waits in Review while the outfits go on), `outfits` (`plan` picks 8: varied, half with a jacket where that suits, at most 2 with pieces not bought yet; none for old clothes), then `done` or `failed`. Each is drawn by `draw.js`, checked by Sonnet, cut out (`cutout.js`) and saved as look `n-<item>-<n>` with `from`. One that is still wrong after 3 tries isn't added. A restart carries on where it stopped; a usage limit is retried every 20 minutes. `words` and `short` on an item are its wording for the image model and its short name; older pieces have theirs in `render-queue/pieces.json`. **Make rendered outfits** in an item starts it by hand. The steps below are still there for anything done by hand.

## Photo flow (server.js, prompts in studio.js, pixels in photos.js)

1. **Read** `scanItem`: Haiku gets the photo plus a sheet of it turned four ways (A to D), and returns which way is up and all the details. Hidden sleeves must come back as `unsure`. `originalId` is never changed; the straightened copy is `uprightId`.
2. **Check details** `openItem` in index.html: the owner confirms. `rebuildItem` refuses items that aren't `confirmed`, or tops without a sleeve length. Fields changed by hand are listed in `edited` and are never overwritten by a re-read.
3. **Rebuild** `rebuildPhoto`: FLUX.2 klein through mflux (`studio.py`), then the backdrop is cut out, then the colour is corrected (`matchColour`).
4. **Compare** `CHECK_PROMPT`: Haiku judges colour, type, sleeves, look and damage. Up to 3 tries. A rejection must be specific: Haiku returns `true_colour` and `changes` (part, now, should be), and `correction` adds the measured colour the model drew. A wrong colour is first recoloured to `true_colour` and checked again, then redrawn with that note. The note is kept in `fixNote` so **Rebuild photo** starts from it. A colour the owner set by hand is final and judged by measurement. A failed check call is retried by itself and never triggers a rebuild.
5. **Review**: a pass is used straight away, even over a photo already in use (the owner asked for this). Only rejected photos wait in `draft`. **Rebuild photo** in an item redoes one by hand.

Whole-closet jobs run on the server (`JOBS`, `/api/job`).

Item state: `scanV === 3` read, `confirmed`, `rebuilt`, `draft`.

### Learned the hard way

- The AI background remover (imgly) eats plain fabric and keeps only the print. Rebuilt photos use `cutPlain`, which traces the plain backdrop from the frame. Only use the AI remover on real photos, and always check the result.
- Haiku's colour is an estimate from dim photos. Small differences (under 10 delta E) aren't forced unless the owner set the colour by hand.
- Haiku reads greyish blues as far more vivid than they are, so the rebuild hits a wrong target exactly. `calmColour` limits the target to what the fabric in the photo supports. Don't show the reviewer measured colours: it trusts the number and passes photos that look wrong.
- The image model paints a plain "blue" far too vivid. Describe how light and how muted a colour is (`colourLook`), and never tell it only "too bright".
- Asking for the right view out of four works far better than asking for a rotation angle.

## Outfit picker (public/index.html, "outfit logic")

`rankOutfits`: `baseCombos` > `compatible` > `withLayers` (tries every jacket when it's cold) > `scoreCombo` > `varied` (24, at most 3 per top) > Sonnet picks 3, told to stay near the top. `scoreCombo` starts from `styleScore`, the same looks score as the rendered outfits, then adds occasion, wishes, weather and recent wear. Change looks weights only in `styleScore`. Jackets over shirts lose points outside office, dinner and formal: the owner wears jackets over tees. If Claude fails, `topThree` is shown.

- Colour is measured in lightness, strength and hue (`lch`), not guessed from names. `pairColor` rewards contrast, blue with warm neutrals and related hues, and punishes near-misses such as navy with black. `echo` finds a print colour repeated elsewhere.
- `wishes` reads the "Anything else?" box, loves and avoids before the cut to 24. `taste` learns from votes, favourites and worn outfits per piece and pair.
- `personal` uses the Me tab analysis: `colorHexes`, `contrast` and `fitScores`. Names the owner edits by hand win.
- The **Old** button sets `old` on an item. `judge` holds it back in about 4 picks out of 5 (2 points off, and Sonnet is told to avoid it), so it appears less often rather than never.
- `weatherNeeds(occ)` uses the temperature for the hours the outfit is worn.
- Shoes never count as patterned: the Sambas are tagged striped, which used to block every printed top.

**Pack for a trip** (`openTrip`, `planTrip`): the owner taps the clothes they can take (kept in the browser as `tripClothes`; laundry and Old are allowed). `tripOutfits` makes and scores every outfit from those alone with `scoreCombo`, leaving out today's weather, recent wear and Old. Claude checks the destination's weather and picks one per day by number, so it can't use anything else. If Claude fails or skips a day, `tripNext` fills in. A day shows its rendered picture only when the shoes match too.

## Rendered outfits (tab `#looks`)

Docs in `data/users/local/looks/<id>`: `name`, `group` (Clubbing, Going out or Beach), `jacket` (drives the Jacket on/off buttons; Shirt on/off is worked out from the piece names by `isShirt`), `order`, `image` (asset), `cut` (the owner cut out, transparent webp), `itemIds`, `buy` and `other` (pieces by name), `tip`. Bought pieces are ticked in the profile's `bought` list. Tapping a piece in an outfit shows every outfit that uses it (`showLooksWith`); pieces without a closet id are matched by exact name, so spell them the same in every look. **Choose clothes** (`openWear`, on Today and Rendered outfits) picks several: any of the same kind, together with every other kind (`S.wear`, `fitsWear`). The app only shows them: the pictures were made outside it with FLUX.2 klein through mflux.

What worked: cut the owner out of a full-length photo onto plain grey at 768x1152, pass it as image 1 with each garment's clean photo after it, and ask to replace only the clothes and shoes. The model redraws and lightens the face, so paste the inner face from the real photo back, lined up and matched for exposure. These pictures are personal: never commit them.

Batch drawing lives in `~/.outfit-picker/render-queue/`: `plan.py` writes `jobs.json` and `outfits.md`, `start.sh` draws (`render.py`) and adds each one to the app (`add.js`). Running `start.sh` again carries on where it stopped. Progress is in `render.log` and `add.log`; `added.json` lists what went in or was held back.

`check.js` has Sonnet (`MODEL` in `judge.js`; Haiku for looks without `check.by`) compare every look with the clean photos of its pieces (`judge.js`, `pieces.json`). Slightly off is fine; only a plainly wrong colour, garment, print or body is rejected. A rejected look gets a file in `redo/` with what was drawn and what it must be; `render.py` draws those first, `check.js` swaps the picture in and checks again. After 3 redraws that still fail, the look is set `hidden` and the app leaves it out. The result is in `check` on the look and in `check.log`. A new picture (`image` changed) is checked again by itself. The check is paused while `check.paused` exists; `check.sh` turns it back on and skips looks that already passed. Run `trial.js` after changing the prompt: it tries right and wrong outfits. A look that repeats another is `hidden` with `dup` set to the one kept, and is never checked.

`cut` comes from running the finished picture through `@imgly/background-removal-node` (run it from `~/.outfit-picker`), tightening the alpha and trimming to the figure. A look without `cut` still shows, as a plain rectangle, but never opens Today.

`rankLooks` sorts `S.looks` best looking first, so every list, filter and Previous/Next shares one order (`rank`, `score`, `why`). `lookScore` (through `styleScore`, shared with Pick my outfit) counts colour between all layers (`pairColor`), light and dark contrast, one statement piece, shoes, whether the pieces belong together, fit, skin tone and `taste`; weather and laundry are left out on purpose. Near ties are mixed so one jacket doesn't fill the top. Pieces without a closet photo need their colour and type in `data/users/local/pieces/<id>` (from `render-queue/piece-info.json`), or the score guesses from the name. After changing weights, look at the pictures in order before deploying.

Pointing at a piece on a figure lights it up and shows its details (`bodyMap`, `lightPiece`, `showPeek`). It relies on every figure having the same pose: places are given in body heights from the middle of the head, and the hem, jacket opening and cuffs are found by colour. A new base photo means measuring those numbers again. Pieces without a closet photo get a picture from `data/users/local/pieces/<id>` (`name`, `image`), made by `render-queue/pieces.js`. On Today, clicking the outfit opens it; picks use the matching look (`lookFor`).

The page's look is described in `DESIGN.md`. Follow it.

## Telegram bot (telegram.js, stylist.js, shop.js, draw.js)

**Questions** go to Opus (`stylist.js`) with the whole wardrobe, the shopping list, every rendered outfit (`looks`, best first), the last pieces photographed in shops, the last pictures sent and the recent chat. It answers with `reply` plus what to send: `looks` (rendered outfits), `draw` (new outfits by piece key) or `trio` (three with a shop piece: jacket, no jacket, random). `resolve` keeps only pieces and outfits that exist, and sends the rendered picture when an outfit to draw already has one. It draws only when the owner clearly asks for a new picture (they asked for this); "outfits" always means rendered ones.

**Drawing** (`draw.js`) follows the batch recipe: `render-queue/base.jpg`, the pieces' pictures and wording from `render-queue/pieces.json`, then the real face pasted back. A shop photo is first redrawn as a clean product photo. Sonnet checks each picture and it's redrawn once if something is plainly wrong. Each outfit is sent as soon as it's finished, and the chat keeps working meanwhile. Drawn outfits are only sent, not added to Rendered outfits.

**Reasons and ratings**: Opus gets every rendered outfit's rating and reasons (`outOf5`, `scorer().why`), how many good outfits each piece makes, and the best and weakest pairings (`pairings`) of the piece being discussed, so it never invents a number. `about` in its reply keeps the topic for the next message, and a shop photo under discussion is attached again. The last 40 messages are remembered. The owner's name for a piece beats its photo colour (`colours`: the black zip jacket reads as navy).

Chat memory is in `data/telegram-chat.json` and the newest ten shop photos in `data/shop-photos/`. Both are personal: never commit them.

**Shop photos**: `judge` has Opus read it once (`PROMPT`), then `decide`: a match with the shopping list means buy it; anything else gets 1 to 5.

- The score is half maths, half Opus's `taste` (jackets and shoes 35% maths, accessories all taste). The maths is `styleScore` taken straight from `public/index.html` (`page()` cuts it out between markers), averaged over the best outfit with each partner piece and placed on `SCALE`. Same job as an owned piece: at most 2. Breaks a rule: 1. Taste of 2 or less caps the score, and 5 needs taste 5.
- Shopping list: `data/users/local/shopping/<id>` (`name`, `want`, `limit` in A$, `qty`, `left`, `piece` = the name used in rendered outfits, ticked in the profile's `bought`). Rules such as no hoodies: `shopRules` in the profile. Both are personal: never commit them.
- `telegram-setup.sh` asks for the bot token, stores it in `~/.outfit-picker/.env` (`TELEGRAM_BOT_TOKEN`) and prints a one-time pairing link. Only the paired chat (`data/telegram.json`) gets answers. The token is removed from `process.env` at start so child programs never see it; never log it.
- It asks Telegram for messages, so it only answers while the Mac is awake. Messages sent meanwhile (up to a day) are answered when it wakes.
- To test, set `TELEGRAM_API` to a local stand-in server.

## Stylist files for another chat (export-chat.js)

Makes `my-stylist/My stylist.md` and two labelled pictures of the clothes, for the owner to upload to a chat app. Remake them after the closet or shopping list changes. Run it from the running copy, which has the packages: `cp export-chat.js ~/.outfit-picker/ && cd ~/.outfit-picker && ./node/bin/node export-chat.js data "<source folder>/my-stylist"`. `about.md` and `notes.md` in that folder are written by hand (habits, corrections, undecided buys) and are added to the file, so update them when those change. The whole folder is personal and ignored by git.

### Next improvements, not started

- If `db.json` can't be read, the server starts empty and the next save overwrites it. Keep a backup and refuse to overwrite.
