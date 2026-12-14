import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Resolve a SoundCloud URL or search query using yt-dlp.
 * Handles SoundCloud's HLS (.m3u8) streams automatically.
 */
async function resolveTrack(input) {
  const target = /^https?:\/\//i.test(input) ? input : `scsearch1:${input}`;
  const { stdout } = await execFileAsync(
    "yt-dlp",
    ["--dump-single-json", "--no-playlist", "--no-warnings", target],
    { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 }
  );

  const info = JSON.parse(stdout);
  const entry = info.entries?.[0] || info;

  if (!entry?.url && !entry?.webpage_url) {
    throw new Error("Could not resolve a playable SoundCloud track.");
  }

  return {
    title: entry.title || "Unknown Track",
    artist: entry.uploader || entry.artist || "SoundCloud",
    durationSec: typeof entry.duration === "number" ? entry.duration : 0,
    artUrl: entry.thumbnail || "",
    streamUrl: entry.url || entry.webpage_url,
    webpageUrl: entry.webpage_url || target,
  };
}

/**
 * Play a SoundCloud track or search query via mpv (native HLS support)
 * while showing live progress bar + album art on Discord RPC.
 */
export async function runPlayMode(rpc, query) {
  if (!query) {
    throw new Error('Usage: node src/cli.js play "<soundcloud url or search query>"');
  }

  console.log(`[play] Resolving "${query}" via yt-dlp...`);
  let track;
  try {
    track = await resolveTrack(query);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error("yt-dlp not found. Install it in Termux: pkg install python && pip install yt-dlp");
    }
    throw err;
  }

  console.log(`[play] Track: ${track.title} — ${track.artist}`);
  if (track.durationSec) {
    const mins = Math.floor(track.durationSec / 60);
    const secs = String(Math.floor(track.durationSec % 60)).padStart(2, "0");
    console.log(`[play] Duration: ${mins}:${secs}`);
  }

  const startMs = Date.now();
  const endMs = track.durationSec ? startMs + track.durationSec * 1000 : undefined;

  await rpc.setTrack({
    title: track.title,
    artist: track.artist,
    artUrl: track.artUrl,
    startMs,
    endMs,
  });

  console.log("[play] Starting mpv (Ctrl+C to stop)...");

  return new Promise((resolve, reject) => {
    const mpv = spawn(
      "mpv",
      ["--no-video", "--really-quiet", "--msg-level=statusline=status", track.streamUrl],
      { stdio: "inherit" }
    );

    mpv.on("error", (err) => {
      rpc.clearTrack();
      if (err?.code === "ENOENT") {
        reject(new Error("mpv not found. Install it in Termux: pkg install mpv"));
      } else {
        reject(err);
      }
    });

    mpv.on("close", (code) => {
      console.log(`[play] Playback finished (mpv exit ${code ?? 0})`);
      rpc.disconnect();
      resolve();
    });
  });
}
