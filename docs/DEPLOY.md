# Deploying Virtual Closet as a hosted app

The app ships two modes:

- **Desktop** — one person on one machine, no accounts. `./run.sh`, done.
- **Hosted** — anyone with the URL can sign up, gets `$FREE_CREDIT_USD` of free
  generation, and adds their own key when it runs out. This document is for that.

## Why it has to be a VM

Not a preference — the code needs three things serverless platforms do not give:

- `better-sqlite3`, a native module, holding one database file.
- A writable disk for `data/app.db`, plus uploads and generated output.
- A long-running process: generation is a serial in-process queue, and an
  OpenRouter video job can run 20 minutes.

One small VM with a persistent volume is the whole target. 2 vCPU / 4 GB is
plenty for a handful of concurrent users; generation is serialised anyway.

## Environment

Hosted mode is off unless `PUBLIC_URL` is `1` (or `true`) — any other value is
treated as off, so do not put a URL in it. Every variable below is read at boot,
so set them before starting.

| Variable | Required | What it does |
|---|---|---|
| `PUBLIC_URL` | yes | Must be `1`. Turns on hosted mode: signup, per-account data, wallet gating, and the redirect to `/login` for anyone without a session cookie. |
| `SESSION_SECRET` | yes | 32+ random characters. Signs session cookies and encrypts stored API keys. Rotating it logs everyone out. |
| `OPENROUTER_MANAGEMENT_KEY` | yes | Mints each new account's `$2` subkey. Create it at <https://openrouter.ai/settings/management-keys>. A management key cannot generate, only provision. |
| `FREE_CREDIT_USD` | no | Default `2`. The credit limit on each minted subkey. |
| `RESEND_API_KEY`, `MAIL_FROM` | yes | Login codes. Without them signup fails loudly rather than pretending to send mail. |
| `APP_STORAGE_DIR` | no | Where the database and files live. Set it to the mounted volume, e.g. `/data`. |
| `OPENROUTER_API_KEY` | desktop only | In hosted mode each account's key comes from its wallet; this value is not used for requests, so do not rely on it as a fallback. |

Generate a secret with:

```bash
openssl rand -base64 48
```

## Run it

```bash
docker compose up -d --build
docker compose logs -f
```

`docker-compose.yml` mounts a named volume at `/data` and sets
`APP_STORAGE_DIR=/data`. Put the variables above in a `.env` file beside it, or
in the compose file's `environment:` block.

Behind a reverse proxy, terminate TLS and forward to port 3000. The app binds
inside the container and trusts the proxy for `X-Forwarded-*`.

## The money

The free tier is not a ledger the app maintains — it is a real OpenRouter key
with a hard `limit`, so OpenRouter refuses to spend past it. When the key is
exhausted the API returns `402 credit_exhausted` and the account has to paste its
own key.

That does not cap *you*. Free credit is your money: 100 signups is about $200,
1,000 is about $2,000. Before opening the URL publicly:

1. Set a monthly spending limit on the OpenRouter account that owns the
   management key.
2. Decide whether signup is open or code-gated. An open form is a credit card
   for anyone who finds it.
3. Watch the balance. `GET https://openrouter.ai/api/v1/credits` with the
   management key shows what is left.

Measured costs from a real run: about $0.055 per try-on image, about $0.24 per
8-second video, about $0.0013 per agent turn. Video dominates.

## What to know before you take photos from strangers

The moment the URL is public you are accepting images of real people, including
minors, and generating images of them. That is not a code problem and no deploy
step fixes it. At minimum:

- An age gate at signup, and a moderation check on every uploaded photo before
  any generation runs.
- A takedown address and a privacy policy that says what you keep and for how
  long.
- A deletion path — an account can be closed and its rows and files removed.

The tenancy work makes deletion possible (every row carries `owner_id`, files
live under `accounts/<id>/`); it does not do the review for you.

## Backups

Everything is one directory:

```bash
sqlite3 /data/app.db ".backup '/backup/app.db'"
tar czf /backup/files.tgz -C /data uploads outputs
```

Copy the two out somewhere else nightly. That is the whole state.

## Upgrading

The schema migrates itself on boot: new tables and the `owner_id` column are
added when missing, existing rows default to the local owner. Take a backup
first anyway.

```bash
git pull && docker compose up -d --build
```

## Health

- `curl -fsS http://127.0.0.1:3000/login` → 200 when the app is up.
- `sqlite3 /data/app.db "select count(*) from account"` → signups so far.
- `sqlite3 /data/app.db "select count(*), round(sum(limit_usd),2) from account_wallet"`
  → wallets minted and credit granted.
- Any `credit_exhausted` 402s in the logs are normal traffic, not errors.
