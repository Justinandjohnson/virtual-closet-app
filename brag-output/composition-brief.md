# Hyperframes Composition Brief: Virtual Closet

## Objective
Create a short launch-style brag video for Virtual Closet.

## Output
- Composition directory: `brag-output/composition/`
- Rendered video: `brag-output/brag.mp4`
- Format: landscape — 1920x1080
- Duration: 19 seconds

## Source Material
- Project root: `/Users/jjohnson/.config/openchamber/chats/2026-12-03/session-0b631575-d83f-4021-b20e-372d8e12c33b/virtual-closet-app`
- Primary files read: `src/app/page.tsx`, `src/app/globals.css`, `src/app/layout.tsx`, `README.md`
- Product name: Virtual Closet
- Tagline / strongest claim: "Try on your own closet items before you buy." / "one user, one database, one machine."
- Key UI or visual moment to recreate: the dark app shell — header brand + step chips (Tag / Dress / Try-on), the closet tray with AI tag chips, the "Your fit" body-slot bar, the blue "Generate fit" button, the try-on result stage with ▶ video.
- Copy that must appear verbatim:
  - "This is you"
  - "Virtual Closet"
  - "Generate fit"
  - "One user. One database. One machine."

## Creative Direction
- Tone preset: default
- Creative direction: sleek dark-mode product film — the app doing its thing
- Interpretation: clean and confident; fast motion with readable holds; one dry, memorable claim at the end.
- Angle: the first thing you see is *you*, the last thing you see is *you wearing your own clothes* — a private AI stylist that never leaves the machine.
- Hook: a photo lands and the app says "This is you"
- Outro / punchline: "One user. One database. One machine." → wordmark
- Avoid:
  - Generic SaaS language
  - Abstract filler visuals
  - Unrelated visual redesign

## Visual Identity
- Background: `#121316`
- Text: `#e8e8e6`
- Accent: `#4a9eff`
- Accent soft: `#1c2f42`
- Card: `#1d1f23`
- Muted: `#9a9ba0`
- Border: `#33363b`
- OK: `#4ade80`
- Display font: system-ui grotesk (Inter / SF-like)
- Body font: same
- Visual references from the project: app shell, tag chips, body-slot bar, Generate fit button

## Storyboard
Use the storyboard in `brag-output/brag-plan.md` as the creative contract.

Scene summary:
1. Hook "This is you" — 2.5s — photo lands in the hero; "This is you" settles; brand in header
2. Drop your clothes / AI tags — 4.0s — 3 garments drop in, tag chips type on
3. Outfit builder — 4.0s — 3 body slots fill; Generate fit pulses
4. Try-on + video — 5.5s — try-on result appears; ▶ video fires
5. Outro — 3.0s — "One user. One database. One machine." → wordmark

## Audio
- Audio role: warm upbeat bed with motion-matched UI accents
- Audio arc: bed in → build → swell on reveal → fade under the final claim
- Music: `assets/music/happy-beats-business-moves-vol-1-by-ende-dot-app.mp3`
- Music treatment: start ~0.4s; small swell into the try-on reveal; fade under the wordmark
- Music cue guidance: bundled preset, 120.19 BPM; strong cues 16.02–23.52s; beat grid ~0.5s from 3.02s
- Audio-reactive treatment: subtle; the accent glow behind the hero and result card breathes with the music's low-end; no waveform bars
- Audio-coupled moments:
  - Scene 2 — tag chips typing (key ticks), garment arrivals (card sounds)
  - Scene 3 — body slots filling (soft clicks), Generate fit (press)
  - Scene 4 — try-on reveal (impact), ▶ video (play tick)
  - Scene 5 — three claims (soft ticks), final fade
- SFX selection guidance: use the skill's `sfx-analysis.md`; soft UI ticks, card sounds, one clean impact
- Exact SFX choice: Hyperframes chooses filenames, timestamps, density, volume
- Audio files: music copied into `brag-output/composition/assets/music/`

## Hyperframes Instructions
Load the composition-building Hyperframes domain skills — `hyperframes-core`, `hyperframes-animation`, `hyperframes-creative`, `hyperframes-keyframes`, `hyperframes-cli`. /brag is its own workflow: do not enter the `hyperframes` entry-point intent interview and do not route into its generic promo / launch-video workflow.

Requirements:
- Show at least one real UI, copy, or visual element from the source project.
- Keep all text readable in the final render.
- Keep the video within 15-25 seconds.
- Include the planned music/SFX layer.
- Beat-lock 1-3 major moments to strong cues (±0.15s); snap sequential events to consecutive beats (±0.10s).
- Run `hyperframes check` before render — it is brag's single gate.
