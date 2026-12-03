# Orkora walk-through videos

Two cuts from one demo: a 3-minute 16:9 walk-through and a vertical short (under a minute). Scripts are in `../WALKTHROUGH_SCRIPTS.md`. Every screen comes from the LOCAL demo (fictional organiser Lumen Collective). Never film production.

## What is here

| File | Purpose |
|---|---|
| `audio/long.mp3`, `audio/short.mp3` | The two Cillian narration takes from Higgsfield (15 Nov 2026) |
| `scenes-long.json`, `scenes-short.json` | Scene order, frame, caption, and the seconds of the take each scene uses |
| `seed-walkthrough.cjs` | Adds the live room, recordings, feedback, followers and a thank-you campaign to the demo |
| `capture-walkthrough.cjs` | Films the new screens into `frames/` |
| `render-walkthrough.py` | Builds the videos |

Scenes that already exist in the onboarding video reuse `../pipeline/frames`.

## Steps (on your computer, PowerShell)

Run each block from `C:\dev\orkora\orkora-explainer-video`.

**1. Database** (Docker Desktop running, `orkora-postgres` container up; same as the onboarding video)

```powershell
$env:DATABASE_URL = "postgresql://orkora:orkora@localhost:5432/orkora_video"
node pipeline\seed-demo.cjs
node walkthrough\seed-walkthrough.cjs
```

**2. Servers** (two separate windows, leave them running)

```powershell
node pipeline\launch.mjs api
```

```powershell
node pipeline\launch.mjs web
```

Wait until `http://localhost:3100` opens in a browser.

**3. Capture** (a third window)

```powershell
cd walkthrough
node capture-walkthrough.cjs
```

It writes 14 images into `walkthrough\frames`. Open a few to check them. To redo one, pass its name, for example `node capture-walkthrough.cjs w-live-qa`.

**4. Render**

```powershell
python render-walkthrough.py scenes-long.json
python render-walkthrough.py scenes-short.json
```

Results: `walkthrough\orkora-walkthrough-3min.mp4` and `walkthrough\orkora-walkthrough-short-vertical.mp4`.

## Notes

- The narration was recorded as one take per video. `scenes-*.json` cuts it at the pauses between lines. If a scene starts or ends mid-word, adjust that scene's `audio` seconds (and the neighbour's) and render again.
- The capture sets the summit to "live" while filming the live room and puts it back to "published" at the end.
- `seed-walkthrough.cjs` reads the local API's `REFRESH_TOKEN_PEPPER` from `apps/api/.env` so document open counts match. It never prints it.
- `apps/web/public/demo-video/summit-slides.pdf` is the demo PDF the thank-you campaign links to (that folder is kept out of git).
