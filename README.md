# time — a focus timer that lives in the cloud

time is a Pomodoro & Flowtime timer for students, inspired by
[Focus Timer](https://github.com/focustimerhq/FocusTimer) (formerly *gnome-pomodoro*).
The difference: **the timer runs on your server**, not on a device.

- Start a pomodoro from the **GNOME top bar** on Ubuntu and your **phone** buzzes when
  the break starts. Close the lid and it pauses on every device; open it and it carries on.
- Pause it from your phone and the panel on your laptop pauses within milliseconds.
- Each device is just a window onto the same timer, so it can't drift.

| Timer | Stats — day | Stats — month | Preferences |
|---|---|---|---|
| ![Timer](docs/screenshots/timer.png) | ![Stats day](docs/screenshots/stats-day.png) | ![Stats month](docs/screenshots/stats-month.png) | ![Preferences](docs/screenshots/preferences.png) |

| Break overlay | Compact view | GNOME extension preferences |
|---|---|---|
| ![Break overlay](docs/screenshots/break-overlay.jpg) | ![Compact](docs/screenshots/compact.png) | ![GNOME prefs](docs/screenshots/gnome-preferences.png) |

## What's inside

```mermaid
flowchart LR
  subgraph Vercel["Vercel (free Hobby plan)"]
    W[PWA static files]
    F["Rust function<br/>time-server + time-engine"]
  end
  F --- T[(Turso<br/>SQLite in the cloud)]
  Q[Upstash QStash] -- "wakes the function<br/>when a block ends" --> F
  PWA["PWA (phone / browser)"] <-- REST + polling --> F
  GX["GNOME Shell extension"] <-- REST + polling --> F
  CLI["time CLI"] <-- REST + polling --> F
  F -- Web Push --> Phone["phone, app closed"]
```

The same code also runs as one long-lived server (Docker / systemd) with a local SQLite
file, WebSocket push to devices and an in-process scheduler; see *Self-hosting* below.

| Path | What it is |
|---|---|
| `crates/core` | The timer engine: a pure state machine (no I/O) with unit tests. |
| `crates/server` | Sync server library + self-hosted binary: accounts, REST API, live state (WebSocket or polling), Web Push, webhooks. |
| `api/main.rs`, `vercel.json` | The same server packaged as a single Vercel function. |
| `crates/cli` | `time` command line: controls, status-bar output, shell hooks. |
| `crates/wasm` | The engine compiled to WebAssembly for offline use on devices. |
| `web/` | The PWA (vanilla JS, no build step), styled after libadwaita / Focus Timer. |
| `gnome-extension/` | GNOME Shell extension for Ubuntu (GNOME 46–50). |

### How the "cloud timer" works

The state never stores a ticking counter. It stores **when** things happened:
`started_at`, `paused_ms`, `paused_at`, `duration_ms`. Any device computes the time left as

$$
t_\text{left} = d - \bigl(t_\text{now} - t_\text{start} - t_\text{paused}\bigr)
$$

and corrects for clock skew. Whenever the server handles a request, or is woken up at a
deadline (end of block, *"1 minute left"* warning, session expiry), it advances the timer
to "now", saves it and sends push notifications. Auto-started blocks begin at the
**exact** end of the previous one, so a late wake-up never makes the timer drift.

On Vercel nothing runs between requests, so:
- devices **poll** `/api/sync` (the web app every 2 s while a block is active and 4 s
  otherwise; the GNOME panel every 3–5 s) and re-check **exactly when a block ends**, so
  transitions appear on time;
- a device **catches up the moment you look at it**: opening the app (or bringing it back
  from the background), unlocking the computer, coming back to it after two minutes away
  or opening the panel menu fetches the latest state at once. A request left hanging by
  a phone that slept is dropped and sent again, and what happened meanwhile is caught up
  quietly (no stale chimes or prompts);
- a tap lands at the **moment it was made**: the timer runs up to it, applies it and
  runs on, so a slow network or an offline phone replaying its taps never shifts them
  onto the next block. A tap made before another device's newer change (a phone that
  paused while offline, after the computer had started a new block) is dropped instead
  of overriding it;
- saves use a **version check** (compare-and-swap), so two devices pressing buttons at
  the same moment can't overwrite each other;
- **Upstash QStash** calls the function back at the next deadline, so your phone is
  notified even when every device is closed.

## Features

### Everything Focus Timer does

- Pomodoro, short break, long break; configurable durations and **cycles before a long break**
  (session summary in Preferences: $T = c\,p + (c-1)\,s + l$, e.g. $4\cdot25 + 3\cdot5 + 15 = 130$ min).
- **Completion rule:** a pomodoro counts once $f \ge 0.75 \cdot \max(d, d_\text{planned})$
  (shortening a block can't fake a completed pomodoro). Blocks of 20 min or more extended past their
  length count up to twice.
- Confirm starting a break / a pomodoro (or start automatically).
- **Announce time running out** (configurable lead time).
- **Session expiry** after inactivity.
- Pause, resume, skip, stop, reset; **rewind** ("don't count the last minute"); extend / shorten.
- **Screen overlay** during breaks: blurred desktop, countdown, lock-screen and close buttons,
  dismiss with Esc or a swipe up. The screensaver is held off while it is shown.
- Sounds when a pomodoro or break ends, plus **background sounds**
  (brown, pink and white noise, rain, ticking clock). All are synthesized, so there are no audio files.
- **Daily, weekly and monthly statistics**: hour bars, day bars, calendar bubbles,
  pomodoro / break time, interruptions, break ratio.
- **Do Not Disturb** while focusing, **pause on screen lock**, **pause when the laptop sleeps**
  (lid closed), **idle detection**, **start on activity**.
- Panel indicator (icon, time or both); scroll over it to extend or shorten, middle-click to pause.
- Global keyboard shortcuts, CLI, and automation (webhooks + shell hooks).
- Compact view, plus a pop-out always-on-top mini timer in Chrome / Edge.
- Daily automatic database backups.

### Extra, for students

- **Synced everywhere**: GNOME, phone and browser, with **push notifications when the app is closed**,
  including **Start break / Skip** buttons in the notification.
- **Flowtime mode**: focus as long as you're in the zone; the break is proportional,
  $b = \operatorname{clamp}\!\left(\tfrac{f}{r},\, b_\text{min},\, b_\text{max}\right)$ with $r = 5$ by default.
- **Daily goal & streaks**, plus **best focus hours** insight ("you focus best 9–11 AM").
- **Focus rating** after each pomodoro (optional), shown in the day log.
- **Offline-tolerant**: button presses made offline are replayed with the time they happened.
- Presets: 25/5, 50/10, 52/17, 90/20 "exam sprint", 15/3.
- CSV and full JSON export. Your data lives on **your** server.
- **Sample data**: Preferences → Account → *Load Sample Data* adds six weeks of made-up study
  sessions so you can explore Stats; *Remove Sample Data* deletes only those.

## Getting started

### 1. Put the server online

#### Option A — Vercel, free (recommended)

Everything below fits in free plans: Vercel Hobby, Turso Free and Upstash QStash Free.

1. **Database — Turso (free).** Sign up at [turso.tech](https://turso.tech) and create a
   database in the region closest to you. Copy its **URL** (`libsql://…turso.io`) and
   create an **auth token**. With the CLI that's
   `turso db create time`, `turso db show time-cli --url` and `turso db tokens create time`.
2. **Deploy.** On [vercel.com/new](https://vercel.com/new), import this GitHub repository.
   Keep the defaults (no framework). Under *Environment Variables* add:

   | Name | Value |
   |---|---|
   | `TURSO_DATABASE_URL` | the `libsql://…` URL |
   | `TURSO_AUTH_TOKEN` | the token |
   | `TIME_VAPID_SUBJECT` | optional: `mailto:` + your email (defaults to your site's address) |

   Click **Deploy**. The first build compiles the Rust function and takes a few minutes.
3. **Phone notifications with every device closed (optional but recommended).**
   In the Vercel project: *Storage / Integrations → Upstash → QStash*, connect it to the
   project (it adds `QSTASH_TOKEN` and `QSTASH_URL`), then **Redeploy**.
   Without it, transitions still happen on time whenever a device is open. With it, the
   server wakes itself at every block end and pushes to your phone.
4. Open `https://<your-project>.vercel.app`. The first account you create is the owner;
   set `TIME_SIGNUP=open` if friends should be able to join.

Tips:
- Use the **production domain** (e.g. `https://<project>.vercel.app`) on your devices. With
  Vercel's default *Standard Protection*, preview and per-deployment URLs ask for a Vercel login,
  but the production domain is public.
- In *Project → Settings → Functions*, choose the function region closest to your Turso
  database (e.g. both in Frankfurt) for snappier buttons.

#### Option B — Self-hosting

**Try it locally:**

```bash
cargo run --release -p time-server
# → http://localhost:8080  (the first account you create is the owner)
```

**Put it online with HTTPS** (needed for installing the PWA on a phone and for push notifications).
On any small VPS or home server, point a domain at it, then:

```bash
TIME_DOMAIN=time.example.com TIME_CONTACT=mailto:you@example.com docker compose up -d
```

Caddy gets a Let's Encrypt certificate automatically. A systemd unit for running without
Docker is in `deploy/`. Self-hosted, devices get updates instantly over WebSockets and no
QStash is needed.

| Variable | Default | Meaning |
|---|---|---|
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | — | Use a Turso database (required on Vercel) |
| `QSTASH_TOKEN`, `QSTASH_URL` | — | Exact wake-ups on serverless hosts |
| `TIME_PUBLIC_URL` | Vercel's production URL | Address QStash calls back |
| `TIME_MODE` | `serverless` on Vercel, else `persistent` | Override the mode |
| `TIME_BIND` | `0.0.0.0:8080` | Listen address (self-hosted) |
| `TIME_DATA_DIR` | `./data` | SQLite database, push keys, backups (self-hosted) |
| `TIME_WEB_DIR` | `./web` | PWA files (self-hosted) |
| `TIME_SIGNUP` | `first` | `first` = only the first account; `open` = friends can sign up; `closed` |
| `TIME_VAPID_SUBJECT` | `mailto:admin@localhost` | Contact address sent to push services |
| `TIME_BACKUPS` | `7` | Daily backups to keep (self-hosted; 0 disables) |
| `CRON_SECRET` | derived | Protects `/api/cron/tick` (use it from Vercel Cron or cron-job.org) |
| `TIME_WEBHOOKS_ALLOW_PRIVATE` | `0` | `1` lets webhooks target LAN addresses (self-hosting) |

### 2. Phone (PWA)

Open your server's address on the phone and sign in.

- **Android (Chrome):** menu → *Install app*.
- **iPhone (Safari):** Share → *Add to Home Screen*, then open time from the home screen
  (iOS only allows push for installed web apps).

Then go to ☰ → Preferences → Notifications → **Push Notifications**.

### 3. Ubuntu (GNOME Shell extension)

```bash
cd gnome-extension
make install          # builds the zip and installs it for your user
# log out and back in (Wayland), then:
gnome-extensions enable time@cyborgcode.github.io
```

Open the extension's preferences → **Integrations** → *Sign In…*, enter your server
address (e.g. `https://<your-project>.vercel.app`), username and password. You can also paste
a token from the web app (☰ → Preferences → Integrations → *Connect…*). The extension detects
a serverless server automatically and switches to polling (faster while a block runs,
slower while the screen is locked or you're away, with a catch-up the moment you're back). The default shortcuts are
<kbd>Super</kbd>+<kbd>Alt</kbd>+<kbd>P</kbd> to start / pause and <kbd>Super</kbd>+<kbd>Alt</kbd>+<kbd>N</kbd> to skip.

Closing the lid pauses a running pomodoro on every device. Wi-Fi switches off the moment a laptop
starts to sleep, so while a pomodoro runs the extension holds the lid switch (the same lock GNOME
takes while an external monitor is plugged in): closing the lid waits until the pause is on the
server, usually well under a second and never more than 5 s, then the laptop sleeps as usual.
With an external monitor (lid closed, laptop still on) nothing pauses. Opening the lid resumes it,
after you unlock, unless another device changed it meanwhile or you were away longer than a
session lasts (then it stays paused and asks). Turn it off in Preferences → **Behavior**.

### 4. Command line (optional)

```bash
cargo install --path crates/cli
time-cli login --server https://time.example.com
time-cli toggle                     # bind to any key
time-cli status --watch --format '{icon} {time}'      # waybar / polybar / tmux
time-cli hook --on start,finish --exec 'notify-send "time" "$TIME_EVENT: $TIME_PHASE"'
```

## Offline

Both the PWA and the GNOME extension keep working without a connection, and sync
when it comes back:

- The **same Rust engine** that runs on the server is compiled to WebAssembly
  (`crates/wasm`, ~190 KB) and runs on the device. Offline, pomodoros end, breaks start,
  sounds play and the break overlay opens exactly on time.
- The last timer state, settings and lists are cached (browser storage /
  `~/.cache/time-gnome/state.json`), so the apps also open offline.
- Every change (start, pause, skip, ±1 min, settings…) goes into an outbox
  with the time it happened and is **replayed in order** when the server is reachable.
  Items created offline get temporary ids that are swapped for the real ones.
- The header / panel shows *Offline · N to sync* until everything is sent.

One limit: if the server moved the timer on by itself while you were offline (a QStash
wake-up, or another device), a change you made offline is applied after that, not
rewound into the past.

After changing `crates/core`, rebuild the device engine with `tools/build-wasm.sh`.

## Keyboard shortcuts (web app)

| Key | Action | Key | Action |
|---|---|---|---|
| <kbd>Space</kbd> | Start / pause / resume | <kbd>1</kbd> / <kbd>2</kbd> | Timer / Stats |
| <kbd>S</kbd> | Skip | <kbd>C</kbd> | Compact view |
| <kbd>X</kbd> | Stop | <kbd>,</kbd> | Preferences |
| <kbd>R</kbd> | Rewind 1 minute | <kbd>Esc</kbd> | Hide the break overlay |
| <kbd>+</kbd> / <kbd>−</kbd> | Add / remove a minute | | |

## API

Every client uses the same small API, so you can script anything with a device token
(`Authorization: Bearer <token>`).

| Endpoint | |
|---|---|
| `GET /api/timer` · `POST /api/timer` `{"action": "start" \| "pause" \| "resume" \| "toggle" \| "stop" \| "skip" \| "reset" \| "extend" \| "rewind" \| "set_focus", …}` | Timer state / commands |
| `POST /api/timer/{toggle,start,pause,skip,stop,extend?minutes=5,…}` | One-liners for scripts and shortcuts |
| `GET /api/ws?token=…` | Live state (WebSocket, self-hosted) |
| `GET /api/sync` | Timer + settings + list-change counter (polling, serverless) |
| `GET/PUT /api/settings` | Synced settings |
| `/api/blocks` | Session history |
| `POST /api/demo` · `DELETE /api/demo` | Load / remove sample data |
| `GET /api/stats?from=YYYY-MM-DD&to=…`, `GET /api/stats/summary` | Statistics |
| `GET /api/export/blocks.csv`, `GET /api/export/all.json` | Your data |
| `/api/webhooks` | Signed webhooks (`X-time-Signature: sha256=…`) |

## Development

```bash
cargo test --workspace                 # engine tests (cycles, 75% rule, Flowtime, expiry, stats…)
TIME_WEB_DIR=web cargo run -p time-server
TIME_MODE=serverless cargo run -p time-server   # try the Vercel code path locally
cargo build --bin main                 # the Vercel function
cd gnome-extension && make link        # symlink the extension for development
```

The PWA has no build step: edit `web/` and reload. The extension runs on GNOME 46–50 (Ubuntu 24.04 LTS and newer).

## Security notes

- Passwords are hashed with Argon2; device tokens are random 256-bit values stored as SHA-256 hashes,
  and each one can be revoked from Preferences → Integrations.
- Login attempts are rate-limited per username.
- Webhooks are HMAC-signed and can't target private addresses unless you allow it.
- Run it behind HTTPS (the Docker setup does this for you).

## License

GPL-3.0-or-later. time is an independent project, not affiliated with Focus Timer or the
GNOME Foundation; it borrows the design language of libadwaita and Focus Timer's layout.
