# Virtual Closet

Try on your own clothes before you buy them.

Drop one photo of yourself, add photos of the clothes you already own — or let
the agent pull them off Pinterest — and Virtual Closet dresses your photo in
them. You get a still and an eight-second clip.

It runs on your machine. **One user, one database, one machine.**

## Demo

![Virtual Closet demo](docs/demo/virtual-closet-demo.gif)

**[▶ Watch the full-quality version with sound (53s MP4)](docs/demo/virtual-closet-demo.mp4)**

*53s. The closet starts empty — you tell the agent "I want to dress like a black
cowboy". It searches Pinterest, imports the pieces, picks one photo per body
part, renders the try-on, drops you into a desert at golden hour, and animates
it into an eight-second video.*

## What it does

Upload a selfie, add clothes, ask for a look. The app tags each garment, builds
the outfit body-part by body-part, and generates you wearing it in whatever
setting you name.

## Talk to it

You don't have to drive the app by hand. The agent at the bottom of the screen
does the whole thing — you just describe the look.

```
I want to dress like a black cowboy.
```

It searches Pinterest, imports the pieces into your closet, picks one photo per
body part, renders the try-on, and drops you into a scene you name:

```
Put me in a dusty desert at golden hour.
Turn that into a short video.
```

Other things you can say:

- "What's in my closet?" — it reads your items back, with colours and materials.
- "Critique this fit." — it looks at what you're wearing and says what works.
- "Swap the boots for something lighter."
- "Make it a black-tie look instead."
- "Use only single-garment photos." — no cut-outs from outfit photos.

It will also retag an item, delete a fit, or animate an existing look. Spend
caps stop a runaway loop from draining your credit — see `.env.example`.

Voice works the same way, if you set an `OPENAI_API_KEY`: press the mic and
talk instead of typing.

More in [docs/AGENT.md](docs/AGENT.md).

## Run it

You need Node 22+, `ffmpeg` on your `PATH`, and an OpenRouter API key.

```bash
./run.sh          # Windows: run.bat
```

Then add `OPENROUTER_API_KEY` to `.env.local` and run it once more. It serves at
**http://127.0.0.1:3000**.

Everything else — configuration, storage, tests, sharing — is in the code and
`.env.example`.

## Security

It holds your face and your wardrobe, and it binds to loopback on purpose. Read
[SECURITY.md](SECURITY.md) before exposing it to anything.

## License

MIT — see [LICENSE](LICENSE).
