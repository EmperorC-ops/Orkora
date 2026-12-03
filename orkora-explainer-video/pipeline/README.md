# Orkora onboarding video pipeline

Every frame comes from a LOCAL demo of the real app (fictional organiser
"Lumen Collective"). Never film production.

1. Database: `orkora_video` inside the `orkora-postgres` container
   (load `schema.sql`, then `pnpm --filter @orkora/api exec node scripts/migrate.mjs --url=<url>`,
   then `pnpm --filter @orkora/api seed`, then `node seed-demo.cjs` with DATABASE_URL set).
2. Servers: `node launch.mjs api` (port 4100) and `node launch.mjs web` (port 3100).
   Overrides live in the process environment; the repo's .env files are untouched.
   Demo images are served from `apps/web/public/demo-video/` (kept out of git locally).
3. Capture: `npm i playwright`, then `node capture.cjs` (or `node capture.cjs 14 23` for some scenes).
4. Narration: Higgsfield text2speech_v2, engine elevenlabs, preset voice Cillian.
   Finished clips are in `audio/`; `audio-map.json` maps scene id to the clip.
   A changed line needs a new clip and a new entry in the map.
5. Render: `python render.py` (or `python render.py 14 23`; other scenes reuse their clips).
   Captions and scene order live in `scenes.json`.
