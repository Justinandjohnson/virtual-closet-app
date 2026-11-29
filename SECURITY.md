# Security policy

Virtual Closet runs on your own machine and is built for one trusted person.
That shape is deliberate, and it has consequences you should know before you
run it.

## How to report a problem

Please report security issues **privately** — do not open a public issue that
contains a photo, a measurement, an API key, or a `data/app.db`.

If this repository is hosted on GitHub, use the repository's private
vulnerability reporting (Security → Advisories → "Report a vulnerability").
If that is unavailable, contact the repository owner directly and include only
what is needed to reproduce the issue.

## The access-code model

By default the app is **loopback-only**: with `VC_ACCESS_CODE` unset, only
requests addressed to `localhost` / `127.0.0.1` are served, and any other host is
refused. That is the supported mode, and it is the only mode in which the app has
no authentication surface at all.

Setting `VC_ACCESS_CODE` lets you reach the app from another machine:

| Piece | Behaviour |
| --- | --- |
| `GET /?code=<code>` | Login exchange: sets the `vc_access` cookie (HttpOnly, SameSite=Lax, 30 days, `Secure` when the request is HTTPS) and redirects to the same path without the code. |
| `x-vc-access: <code>` header | For API clients, scripts and `curl`, which cannot use the cookie. |
| Unset | Loopback hosts only: a request whose `Host` is not `localhost`, `127.0.0.0/8` or `::1` gets **403** and an explanation. |
| Set | Any host is accepted, but only with the code. Missing or wrong code is **401**, answered as JSON `{"error": …, "code":"access_denied"}` on `/api/` paths. |
| Comparison | Both sides are hashed to a fixed 32 bytes and compared byte-for-byte with no early exit, so the time taken does not reveal how much of a guess was right. |

Read this list as the **limits** of that model, not as a description of an
account system:

- **It is one shared secret.** There is no user table, no per-person identity and
  no roles. Anyone holding the code is indistinguishable from you: they can read
  the profile and every photo, delete the closet, and spend your API credit. The
  cookie they get lasts 30 days, and the only way to revoke one person's access
  is to change the code for everyone.
- **It is not authentication.** It does not tell you who did anything, and it
  does not stop someone who has the code from acting as you. If you need
  separate closets, run separate installs with separate
  `APP_STORAGE_DIR` values — one closet per install is the design.
- **There is no audit log.** Actions are not attributed, and nothing records who
  connected. `data/logs/` holds pipeline and request logs, not an access trail,
  and it is not tamper-evident.
- **It provides no transport security.** The code travels in a URL once and then
  in a cookie or header. Over plain HTTP on a LAN it can be sniffed. Put TLS in
  front of it (a reverse proxy you control) if the network is not trusted.
- **The code is not a rate limit.** It does not slow down guessing beyond
  whatever the proxy does, so use a long random value — not a word or a PIN. The
  only built-in throttles are the per-client voice-session limit and the
  paid-generation caps (`MAX_PAID_ACTIONS_PER_DAY`, plus the per-turn and
  per-session agent budgets). The daily cap counts try-on jobs, video jobs and
  generated looks created since midnight UTC, in the database, so it survives a
  restart. Those caps are what stops a shared code from becoming an open wallet;
  they are not a substitute for choosing a good code.

## What this app does not have

- **No accounts and no per-user isolation.** It is a single-user app with a
  single database. `VC_ACCESS_CODE` gates the door; it does not create users.
- **No authorization model.** Every authenticated request may call every route,
  including deletes and billable generations.
- **No general rate limiting.** Only the realtime voice-session endpoint has a
  per-client throttle, and paid actions have the spend caps above. Any other
  request that reaches the server can be repeated freely.
- **No CSRF surface by design** — but that is a property of "single trusted
  user", not a security feature you can rely on once a shared code exists. Do not
  put this behind a proxy that rewrites origins or forwards `Origin` loosely:
  `/api/voice/session` explicitly rejects cross-origin requests.

## Your keys and your photos

- `.env.local` holds `OPENROUTER_API_KEY` and optionally `OPENAI_API_KEY`, plus
  `VC_ACCESS_CODE` once you set one.
- `data/` (or `APP_STORAGE_DIR`) holds your selfie/reference photos, body
  measurements, generated looks, videos, logs and the SQLite database.
- Both **must stay out of git**. `.gitignore` covers them today, but that does not
  remove anything already in history.
- Never paste keys, the access code, or personal photos into an issue, a pull
  request, a chat, or a screenshot.

## If keys or data were ever committed

**This repository's own history already contains `.env.local` and `data/`.** The
file was added in `2dfd566`, changed in `f41129e`, `1d8ab38` and `379523c`, and
removed from the working tree in `c194959`. The commit that removed it stopped
future tracking; it did **not** remove either from history, from `origin`, or from
any clone. Treat the keys in it as disclosed, and the photos in `data/` as
disclosed.

### Step 1 — rotate, before anything else

Rotate `OPENROUTER_API_KEY` and `OPENAI_API_KEY` at the provider now. **Rotating
comes first, and it is not optional.** Rewriting history does not un-disclose a
secret: the old value is already in the object database, in every clone, in
GitHub's server-side copies and in any backup. A rewrite without rotation leaves
working credentials in place. Pick a new `VC_ACCESS_CODE` too if one was ever
committed.

### Step 2 — purge the history

Run this from a **fresh clone** (a mirror is safest), never in a checkout you
still need, because it rewrites every commit:

```bash
# one-time install of the tool
pip install git-filter-repo

# mirror clone, so all refs come along
git clone --mirror <repo-url> virtual-closet-clean.git
cd virtual-closet-clean.git

# drop the committed env file and the committed data/ tree from every commit
git filter-repo --invert-paths --path .env.local --path data

# filter-repo removes the origin remote as a safety measure; put it back
git remote add origin <repo-url>
```

Then force-push **every** branch and tag, not just the default branch:

```bash
git push --force --all origin
git push --force --tags origin
```

Finally, tell everyone who cloned it to discard their copy and re-clone — their
`origin` still holds the old objects until it is garbage-collected, and their
local clone definitely does. Check forks, collaborators, Actions logs and any
published artifact or backup of the repository as well. If the repository was
ever public, assume the keys were harvested and the photos were downloaded;
rotation is the only remedy, and deleting the data is the only way to make the
photos un-seeable.

### Step 3 — confirm

- `git log --all --oneline -- .env.local` and `git log --all --oneline -- data`
  are empty in the rewritten mirror.
- `git ls-files .env.local data` is empty in a fresh clone.
- The old keys are revoked at the provider (not merely replaced).
- `data/` on your machine is a local directory you backed up somewhere that is
  not this repository.

## Good local hygiene

- Run the app on a machine you control, on loopback only, unless you have set
  `VC_ACCESS_CODE` and understand the single-shared-secret model above.
- Do not install untrusted plugins or edit the source to open the bind address
  unless you understand the trade-off.
- Back up `data/` yourself if it matters; deleting it is permanent.
- Keep `MAX_PAID_ACTIONS_PER_DAY` low enough that a leaked code cannot cost you
  more than you are willing to lose, and rotate the access code like a password.
- Rotate a key immediately if you ever bound the server to a public interface.
