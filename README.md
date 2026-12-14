# soundcloud-android-rpc

Lightweight, zero-dependency Node.js SoundCloud Rich Presence for Android (Termux) and Linux.

- **No Discord app needed** — connects directly to the Discord Gateway WebSocket only while music is playing, and auto-disconnects when idle.
- **No browser needed** — works either with the **official SoundCloud Android app** (`watch` mode via Termux:API) or as an **ultra-light CLI player** (`play` mode via `yt-dlp` + `mpv`, which natively handles SoundCloud HLS `.m3u8` streams).
- **Zero npm packages** — uses Node.js 22+ built-in `WebSocket` and `fetch`.

## 1. Setup

Copy `.env.example` to `.env` and add your Discord token:

```bash
cp .env.example .env
nano .env
```

- `DISCORD_TOKEN` *(required)*: your Discord user token.
- `DISCORD_APP_ID` *(optional)*: create a free app named `SoundCloud` at <https://discord.com/developers/applications> and paste its Application ID to enable **album cover art**.

## 2. Quick test (verify on Discord in 5 seconds)

```bash
node src/cli.js test
```

Close your Discord app on phone/PC if you want—your profile should show **Listening to SoundCloud — SoundCloud RPC Test Track**. Press `Ctrl+C` to stop and go offline cleanly.

## 3. Mode A: Watch the official SoundCloud Android app (Termux)

Install Termux packages (plus the **Termux:API** companion app from F-Droid, and grant it **Notification Access** in Android Settings):

```bash
pkg update
pkg install nodejs termux-api
```

Then run:

```bash
node src/cli.js watch
```

Play any song in the official SoundCloud app—your Discord status updates automatically. Run with `--debug` if you want to inspect raw Android notifications.

## 4. Mode B: Ultra-light Termux CLI player (HLS-compatible)

```bash
pkg install nodejs python mpv
pip install yt-dlp
```

Play any SoundCloud URL or search query:

```bash
node src/cli.js play "https://soundcloud.com/..."
# or search directly:
node src/cli.js play "lofi hip hop"
```

Discord will show the live track title, artist, album cover (if `DISCORD_APP_ID` is set), and live progress bar.

> **Note:** Connecting to the Discord Gateway with a user token is technically against Discord's Terms of Service. This tool only sends `Identify`, `Heartbeat`, and `Presence Update` packets on track changes and disconnects when idle.
