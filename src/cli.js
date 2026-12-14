#!/usr/bin/env node
import { loadEnv } from "./env.js";
import { DiscordGatewayRPC } from "./discord-gateway.js";
import { runWatchMode } from "./watch-android.js";
import { runPlayMode } from "./play-cli.js";

loadEnv();

const args = process.argv.slice(2);
const command = args[0];
const debug = args.includes("--debug");
const positional = args.filter((a) => !a.startsWith("--"));

function printHelp() {
  console.log(`
soundcloud-android-rpc — Lightweight SoundCloud Discord RPC (no Discord app needed)

Usage:
  node src/cli.js test [--debug]
      Send a sample "Listening to SoundCloud" RPC right now to verify your token.

  node src/cli.js watch [--debug]
      Watch the official SoundCloud Android app via Termux:API (termux-notification-list).

  node src/cli.js play "<url or search query>" [--debug]
      Play a SoundCloud track via yt-dlp + mpv (supports HLS) with live progress bar RPC.

Configuration (.env):
  DISCORD_TOKEN            (required) Your Discord user token
  DISCORD_APP_ID           (optional) Discord Application ID for album cover art
  DISCORD_STATUS           (optional) online | idle | dnd (default: online)
  IDLE_DISCONNECT_SECONDS  (optional) Disconnect after N idle seconds (default: 45)
  POLL_INTERVAL_MS         (optional) Poll interval in ms for watch mode (default: 1500)
`);
}

if (!command || command === "help" || command === "-h" || command === "--help") {
  printHelp();
  process.exit(0);
}

const rpc = new DiscordGatewayRPC({
  token: process.env.DISCORD_TOKEN,
  appId: process.env.DISCORD_APP_ID || "",
  status: process.env.DISCORD_STATUS || "online",
  idleDisconnectMs: Number(process.env.IDLE_DISCONNECT_SECONDS || 45) * 1000,
  debug,
});

let stopWatcher = null;

function shutdown() {
  console.log("\n[rpc] Shutting down...");
  if (stopWatcher) stopWatcher();
  rpc.disconnect();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try {
  if (command === "test") {
    const startMs = Date.now();
    const endMs = startMs + 3 * 60 * 1000;
    console.log("[test] Sending sample SoundCloud RPC (press Ctrl+C to stop)...");
    await rpc.setTrack({
      title: "SoundCloud RPC Test Track",
      artist: "soundcloud-android-rpc",
      startMs,
      endMs,
    });
    // Keep alive until user presses Ctrl+C
    await new Promise(() => {});
  } else if (command === "watch") {
    const pollIntervalMs = Number(process.env.POLL_INTERVAL_MS || 1500);
    stopWatcher = await runWatchMode(rpc, { pollIntervalMs, debug });
  } else if (command === "play") {
    const query = positional.slice(1).join(" ").trim();
    await runPlayMode(rpc, query);
    process.exit(0);
  } else {
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
  }
} catch (err) {
  console.error("[error]", err?.message || err);
  rpc.disconnect();
  process.exit(1);
}
