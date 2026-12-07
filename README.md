# Virtual Closet

A local, single-user virtual try-on closet. Upload a photo of yourself, drop in
photos of clothes you own (or want), build outfits by body slot, and generate a
try-on image of *you* wearing them. A chat agent and a realtime voice agent can
see the current fit, critique it, and drive the app.

It is a self-hosted tool, not a service: **one user, one database, one machine.**

## Demo

![Virtual Closet demo](docs/demo/virtual-closet-demo.gif)

**[▶ Watch the full-quality version with sound (38s MP4)](docs/demo/virtual-closet-demo.mp4)**

*38s. The closet starts empty — you tell the agent "I want to dress like a black cowboy". It searches Pinterest, imports the pieces, picks one photo per body part, renders the try-on, drops you into a desert at golden hour, and animates it into an eight-second video.*

## Features

- **Closet** — drag in photos; a vision model auto-tags category, colour,
  material and description. Searchable (SQLite FTS5). Archive or delete items.
  JPEG, PNG, WebP and HEIC are accepted (up to 15 MB); a HEIC photo is converted
  to JPEG with `ffmpeg` on upload, and rejected with an explanation if `ffmpeg`
  is not installed.
- **Outfit builder** — assign items to body slots (Top, Coat, Bottom, Shoes,
  Hat, Watch, Extra, Other), or use **whole-fit** to extract a complete outfit
  from a single photo. A background picker sets the scene for the fit.
- **Garment decomposition** — split a whole-outfit photo into per-garment crops
  with bounding boxes, then put a single garment into a slot.
- **Try-on generation** — composites the selected items onto your reference
  photo through an image model, with an explicit identity-preservation prompt.
- **Video generation** — animate an existing look with an image-to-video model.
- **Background scenes** — generate a scene, upload one, or import a Pinterest
  scene; the background is stored locally so later generations do not depend on
  the original URL.
- **Pinterest import** — search Pinterest in a real browser and import pins into
  the closet.
- **Hover preview + zoom** — hover thumbnails for a larger view; zoom the stage.
- **Pipeline trace** — a `◉ pipeline` panel lists every AI call (agent, vision,
  image, video, realtime voice, Pinterest) with latency and cost.
- **Text agent** — chat that can assign items, build outfits, generate looks and
  search your closet, with every action validated server-side.
- **Realtime voice agent** — hold a spoken conversation with the same agent over
  OpenAI Realtime, including tool calls that change the app. It needs
  `OPENAI_API_KEY`; there is no keyless voice fallback, and without that key the
  voice button reports that voice is not configured.
- **Export** — writes a self-describing bundle under `data/exports/`: your person
  photo, closet photos, fits and videos, plus a `manifest.json` describing how
  each file was produced. It is a folder on the server, not a browser download.

Everything that is generated is stored on your disk. There is no cloud account
and no sync: one install owns one closet, and the data never leaves the machine
except in the provider calls that generate it.

## What you need

| Requirement | Why | Check |
| --- | --- | --- |
| Node.js **22 or newer** | Next 15 + `better-sqlite3` 12 | `node -v` |
| `ffmpeg` and `ffprobe` on your `PATH` | try-on image downscaling, garment crops, video remux, HEIC conversion | `ffmpeg -version` |
| An **OpenRouter** API key | every image, vision, stylist, decomposition, prompt and agent call | <https://openrouter.ai/keys> |
| An OpenAI key *(optional)* | realtime voice agent only | <https://platform.openai.com/api-keys> |
| Edge, Chrome, or a Playwright Chromium *(optional)* | Pinterest search and import | `npx playwright install chromium` |

`ffmpeg`/`ffprobe` are not npm packages and cannot be installed by
`npm install`. The app still starts without them, but try-on uploads are sent at
full size, garment crops / video remuxing fail, and HEIC photos are rejected
instead of converted.

Pinterest import and search drive a real headless browser. The app first tries
your installed Edge, then Chrome, then Playwright's own Chromium. If none of the
three exists, the Pinterest routes answer **503** and name the command to run:
`npx playwright install chromium` (roughly 150 MB, no admin rights needed).

Generation costs real money on your own key — roughly a few cents per try-on
image at the default model, more for video. Check the model's price on
OpenRouter before running a batch.

## Setup

### Windows: `run.bat`

1. Install Node.js 22+ and ffmpeg (`winget install Gyan.FFmpeg`).
2. Double-click `run.bat`, or run it from a terminal.
3. When it says the key is missing, open `.env.local` and add
   `OPENROUTER_API_KEY=...`, then run `run.bat` again.

### macOS / Linux: `run.sh`

```bash
chmod +x run.sh
./run.sh
```

Install ffmpeg first (`brew install ffmpeg`, or `sudo apt install ffmpeg`).
Then add your key to `.env.local` and run the script again.

Both scripts install dependencies, create `.env.local` from `.env.example`,
build once, and serve on **<http://127.0.0.1:3000>**. They bind to loopback on
purpose — see [Security](#security).

### Manual setup

```bash
npm install
node scripts/setup.mjs        # checks Node/ffmpeg/Pinterest browser, creates .env.local and data/
# now edit .env.local and add OPENROUTER_API_KEY
npm run build
npm start -- -H 127.0.0.1 -p 3000
```

For development with hot reload: `npm run dev` (defaults to port 3000 and, like
`next start`, listens on all interfaces — pass `-H 127.0.0.1` to keep it on
loopback).

> **Add keys before you start the server.** Next.js reads `.env.local` only at
> boot. A key added later has no effect until you restart.

If `npm install` fails while compiling `better-sqlite3`, your Node version has
no prebuilt binary and needs build tools: on Windows install "Desktop
development with C++" from VS Build Tools; on Debian/Ubuntu install
`build-essential python3`.

### Configuration

All variables live in `.env.local`; `.env.example` documents every one the code
reads. The important ones:

| Variable | Required | Purpose |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | **yes** | all image, vision, text, stylist, decomposition and agent calls |
| `OPENAI_API_KEY` | no | realtime voice agent (no fallback exists) |
| `OPENROUTER_IMAGE_MODEL` | no | try-on model (default `bytedance-seed/seedream-5-0-pro`) |
| `OPENROUTER_VISION_MODEL` | no | auto-tagging / stylist |
| `OPENROUTER_DECOMPOSE_MODEL` | no | garment decomposition |
| `OPENROUTER_VIDEO_MODEL` | no | image-to-video |
| `OPENAI_REALTIME_MODEL` / `_VOICE` | no | realtime voice |
| `AGENT_MEMORY_LIMIT` | no | conversation memory rows kept per conversation (default `200`) |
| `MAX_PAID_ACTIONS_PER_DAY` | no | hard daily cap on paid generations (default `100`) |
| `VC_ACCESS_CODE` | no | shared access code; see [Sharing this app](#sharing-this-app) |
| `APP_STORAGE_DIR` | no | where data lives (default `<repo>/data`) |

Model slugs are defaults, not guarantees: providers retire models. If a feature
returns a 404/model-not-found error, point the matching variable at a model you
have verified on OpenRouter.

### Spend caps

Two independent budgets stop a runaway loop from draining your credit:

- `MAX_PAID_ACTIONS_PER_DAY` (**default 100**) is a hard cap on paid work per
  calendar day (UTC): it counts the try-on jobs, video jobs and generated looks
  created since midnight UTC. Once the cap is reached the request is refused with
  HTTP **429** and `{"code":"spend_cap"}`, and the message says which value to
  raise. It is stored in the database, so restarting does not give you more; the
  count drops at midnight UTC, or immediately if you raise the value in
  `.env.local` and restart.
- `AGENT_MAX_PAID_ACTIONS_PER_TURN` (**default 3**) and
  `NEXT_PUBLIC_AGENT_MAX_PAID_ACTIONS_PER_SESSION` (**default 6**) cap how much
  one agent reply / one voice session may spend. Raising the session value
  requires a rebuild: `NEXT_PUBLIC_*` is inlined into the browser bundle.

## Sharing this app

The server is loopback-only by default, and that is the supported mode.

If you need to reach it from another device on your own LAN (a laptop opening
your desktop's closet, or a reverse proxy in front of it), set an access code
first:

```bash
# .env.local
VC_ACCESS_CODE=pick-a-long-random-value
```

Then restart. Every request must carry the code:

- **Browser:** open `http://<host>:3000/?code=<code>` once. The app sets an
  `vc_access` cookie (HttpOnly, SameSite=Lax, 30 days) and redirects to the same
  page without the code in the URL.
- **API clients, scripts, curl:** send the header `x-vc-access: <code>` on every
  request.

A wrong or missing code returns **401** (`{"code":"access_denied"}` on `/api/`
paths). With no code configured, a request whose `Host` is not loopback returns
**403** with a message telling you to set `VC_ACCESS_CODE`.

What this is and is not:

- It is a **single shared secret**. Everyone who has it is the same user: they
  see your photos, measurements and closet, can delete anything, and spend your
  API credit. The spend caps above are the only thing that limits the damage.
- It is **not per-user authentication**. There are no accounts, no roles, and no
  way to withdraw one person's access short of changing the code for everyone, and
  **no audit log** of who did what. If two people need separate closets, run two
  installs with two data directories — one closet per install is the design.
- It does **not encrypt traffic**. Behind a proxy, terminate TLS there; on plain
  LAN HTTP the code is readable by anyone who can sniff the network.
- With `VC_ACCESS_CODE` unset, only loopback hosts are served. Do not put it
  behind a proxy or port-forward without setting the code, and do not set a short
  or guessable one.

## Where your data lives

By default everything is under `data/` in this checkout:

| Path | Contents |
| --- | --- |
| `data/app.db` | SQLite: profile and body measurements, closet, outfits, looks, videos, notes, agent memory |
| `data/uploads/` | your reference/selfie photos, closet items, garment crops |
| `data/outputs/` | generated try-on images and videos |
| `data/exports/` | export bundles created by the export feature |
| `data/logs/` | pipeline/app logs |

Set `APP_STORAGE_DIR` to keep all of it outside the repository.

### Reset / start over

Stop the server, delete the data directory (`data/`, or the path in
`APP_STORAGE_DIR`), and start again. The database schema is created on the first
request, so the app comes back empty ("Person photo: NOT SET"). **Deleting the
directory deletes your photos and generated looks permanently** — there is no
undo. Back it up first if it matters.

## Tests

```bash
npm test                 # same as: npm run test:provider
npm run test:security    # access-gate contract, offline
npm run test:voice       # needs a running server; no provider cost
```

- `npm test` runs the offline provider/prompt contract suite (`scripts/contract-test.ts`).
  No network calls, no cost. It writes only to a temporary directory.
- `npm run test:security` runs `scripts/security-test.ts`: loopback detection,
  the constant-shape code comparison, the login exchange, cookie and header
  admission, and the cookie's flags. Offline, no server, no database.
- `npm run test:voice` checks the realtime voice endpoint against a running
  server (`scripts/voice-real-test.mjs`): that `/api/state` answers, that the
  access-code gate behaves as documented when `VC_ACCESS_CODE` is set, and that
  `/api/voice/session` refuses the wrong content type and accepts a staged app
  snapshot. It makes **no billable provider call**. It needs the server to be
  running (`npm start`) and honours `VC_BASE_URL` if the server is not on
  `http://127.0.0.1:3000`.
- `npm run typecheck` runs `tsc --noEmit`.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Every AI button errors with "AI features are not configured" | key missing, or the server started before the key was added. Add it and **restart**. |
| `EADDRINUSE` / "port 3000 already in use" | something else owns the port. `npm start -- -H 127.0.0.1 -p 3001` (and open `http://127.0.0.1:3001`). |
| Try-on "works" but is slow and uploads feel heavy | `ffmpeg` is not on `PATH`; images are sent undownscaled. Install it. |
| An iPhone HEIC photo is refused with `heic_unsupported` | `ffmpeg` is not on `PATH`, so the photo cannot be converted to JPEG. Install `ffmpeg`, or export the photo as JPEG from Photos and retry. |
| Garment decomposition fails or saves no crops | `ffmpeg`/`ffprobe` missing, or `OPENROUTER_DECOMPOSE_MODEL` is unavailable. |
| `better-sqlite3` fails to load after changing Node | `npm rebuild better-sqlite3` (and check the Node major version). |
| `npm install` fails compiling `better-sqlite3` | no prebuilt binary for your platform; install build tools (see Setup). |
| Pinterest returns 503 and mentions `npx playwright install chromium` | no Edge, Chrome or Playwright Chromium was found. Run that command once in the repo. |
| Pinterest import returns nothing, or `Executable doesn't exist` | same cause; the headless browser could not start. |
| Voice button says voice is not configured | `OPENAI_API_KEY` is unset. There is no fallback voice pipeline. |
| 429 with `spend_cap` in the body | the daily paid-generation cap (`MAX_PAID_ACTIONS_PER_DAY`, default 100) is reached. Wait for the day to roll over, or raise it deliberately. |
| The agent "forgets" older chat | `AGENT_MEMORY_LIMIT` (default 200) keeps only the newest rows per conversation; the model itself only reads the most recent turns. |
| 402/429 from OpenRouter | out of credit or rate limited; check your OpenRouter account. |
| A feature returns 404 "model not found" | the default model slug was retired; override it in `.env.local`. |
| Export created a folder but no download | export writes to `data/exports/` on the server and returns that path. With `open: true` it also asks the host OS to open a file-manager window. |

## Security

Read [SECURITY.md](SECURITY.md) before you expose this to anything.

- **The server binds to `127.0.0.1` by default.** `run.bat` and `run.sh` pass
  `-H 127.0.0.1`; plain `npm start` without flags listens on all interfaces, so
  always pass the host flag if you start it yourself.
- **`VC_ACCESS_CODE` is a shared secret, not authentication.** With it unset the
  app only serves loopback hosts. With it set, every request needs the code
  (cookie for the UI, `x-vc-access` for API clients). There are still no
  accounts, no per-user isolation and no audit log — anyone with the code is you.
  See [Sharing this app](#sharing-this-app).
- **There is no general rate limiting.** The only throttles are the per-client
  voice-session limit and the paid-generation caps (`MAX_PAID_ACTIONS_PER_DAY`
  and the per-turn / per-session agent budgets). Everything else a reachable
  client can do, it can do as often as it likes. This is a single-trust-domain
  app.
- **It holds sensitive personal data**: face/selfie photos, body measurements,
  your wardrobe, generated images, and conversation memory.
- **Do not expose it to a network you do not control** — no port forwarding, no
  tunnels, no reverse proxy, no `0.0.0.0` on shared Wi-Fi. If you deliberately
  share it on your own LAN, set `VC_ACCESS_CODE` and understand that you are
  sharing all of the above.
- **`.env.local` holds your keys and `data/` holds your photos. Both must stay
  out of git.** They are ignored by `.gitignore` today, but this repository's
  history still contains both from earlier commits — rotating the keys and
  rewriting history is mandatory before publishing. See
  [SECURITY.md](SECURITY.md).
- The OpenAI key never reaches the browser; provider credentials are used only
  server-side. Uploaded images *are* sent to the model provider you configure —
  that is how generation works.
- The export endpoint can ask the host OS to open a file-manager window when
  called with `open: true`; on a shared or headless machine, avoid it.

## License

MIT — see [LICENSE](LICENSE). Model providers, Pinterest and any imported
content keep their own terms; this license covers the code in this repository.
