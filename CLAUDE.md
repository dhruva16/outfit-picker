# Outfit Picker

A local wardrobe app: Node server with no framework, one HTML page, `claude -p` for AI calls, and a local image model.

## Where it runs

- This folder is the source. The running copy is `~/.outfit-picker` (port 3000, launchd service `com.outfitpicker.server`).
- To deploy, copy `server.js photos.js studio.js studio.py package.json` to `~/.outfit-picker/` and `public/index.html` to `~/.outfit-picker/public/`. The server restarts itself once it's idle. `install.sh` does a full install.
- The closet (`data/db.json`) and photos (`data/assets/`) exist only in `~/.outfit-picker/data`. They are personal: never commit them. Back up `db.json` before changing data.
- Node may not be on PATH. Use `~/.outfit-picker/node/bin/node`.
- To test safely, copy the app and its `data` to a temp folder, link `node_modules` and `py`, and run it with another `PORT` and the service's `CLAUDE_BIN`, `PATH` and `CLAUDE_CONFIG_DIR`.

## Claude accounts

`runClaude` uses `~/.claude-account2` (Claude 2). Only if that is signed out does it use `~/.claude` (Claude 1), with `--setting-sources "" --strict-mcp-config` so personal instructions, hooks and connectors stay out of the app's prompts. Usage limits never trigger the switch.

## Photo flow (server.js, prompts in studio.js, pixels in photos.js)

1. **Read** `scanItem`: Haiku gets the photo plus a sheet of it turned four ways (A to D), and returns which way is up and all the details. Hidden sleeves must come back as `unsure`. `originalId` is never changed; the straightened copy is `uprightId`.
2. **Check details** `openItem` in index.html: the owner confirms. `rebuildItem` refuses items that aren't `confirmed`, or tops without a sleeve length. Fields changed by hand are listed in `edited` and are never overwritten by a re-read.
3. **Rebuild** `rebuildPhoto`: FLUX.2 klein through mflux (`studio.py`), then the backdrop is cut out, then the colour is corrected (`matchColour`).
4. **Compare** `CHECK_PROMPT`: Haiku judges colour, type, sleeves, look and damage. Up to 3 tries. A failed check call is retried by itself and never triggers a rebuild.
5. **Review**: a pass is used straight away, even over a photo already in use (the owner asked for this). Only rejected photos wait in `draft`. **Rebuild photo** in an item redoes one by hand.

Whole-closet jobs run on the server (`JOBS`, `/api/job`).

Item state: `scanV === 3` read, `confirmed`, `rebuilt`, `draft`.

### Learned the hard way

- The AI background remover (imgly) eats plain fabric and keeps only the print. Rebuilt photos use `cutPlain`, which traces the plain backdrop from the frame. Only use the AI remover on real photos, and always check the result.
- Haiku's colour is an estimate from dim photos. Small differences (under 10 delta E) aren't forced unless the owner set the colour by hand.
- Asking for the right view out of four works far better than asking for a rotation angle.

## Outfit picker (public/index.html, "outfit logic")

`baseCombos` > `compatible` > `scoreCombo` > top 24 > `withLayers` > Sonnet picks 3. If Claude fails, the top 3 scores are shown.

### Next improvements, not started

1. Apply the "Anything else?" request and the profile's loves/avoids before the cut to 24.
2. Limit how often one top or bottom can appear in the 24. The fallback picks often repeat the same top.
3. Reduce the random term (1.2), which outweighs the real signals (0.5 to 0.6).
4. Learn from votes at item and colour level, not only the exact outfit.
5. Use the temperature for the hours the outfit is worn, not the overnight low.
6. If `db.json` can't be read, the server starts empty and the next save overwrites it. Keep a backup and refuse to overwrite.
