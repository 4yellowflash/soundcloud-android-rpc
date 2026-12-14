import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lookupSoundCloudTrack } from "./soundcloud-lookup.js";

const execFileAsync = promisify(execFile);
const SOUNDCLOUD_PACKAGES = new Set([
  "com.soundcloud.android",
  "com.soundcloud.android.debug",
]);

/**
 * Parse Termux:API local timestamp ("YYYY-MM-DD HH:MM:SS") to epoch ms.
 */
function parseWhenMs(whenStr) {
  if (!whenStr) return 0;
  const isoLocal = String(whenStr).trim().replace(" ", "T");
  const ms = Date.parse(isoLocal);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Query active Android notifications via Termux:API (`termux-notification-list`).
 */
async function listNotifications() {
  const { stdout } = await execFileAsync("termux-notification-list", [], {
    timeout: 8000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return JSON.parse(stdout || "[]");
}

/**
 * Extract track metadata from a SoundCloud media notification.
 */
function extractSoundCloudTrack(notifications, debug = false) {
  const scNotifs = notifications.filter((n) =>
    SOUNDCLOUD_PACKAGES.has(n.packageName)
  );

  if (debug && scNotifs.length > 0) {
    console.log(
      "[watch:debug] Raw SoundCloud notification(s):",
      JSON.stringify(scNotifs, null, 2)
    );
  }

  // Prefer the SoundCloud media player notification (id === 1) or ongoing notification
  const media =
    scNotifs.find((n) => n.id === 1 && n.title) ||
    scNotifs.find((n) => n.ongoing && n.title) ||
    scNotifs.find((n) => n.title && n.content);

  if (!media) return null;

  const title = (media.title || "").trim();
  const artist = (media.content || media.subText || "SoundCloud").trim();
  if (!title) return null;

  return {
    title,
    artist,
    when: media.when || "",
    whenMs: parseWhenMs(media.when),
  };
}

/**
 * Watch the official SoundCloud Android app via Termux:API and push updates to Discord RPC.
 *
 * Pause detection:
 * - SoundCloud reposts its media notification (updating `when`) when you tap Pause / Play.
 * - If `when` changes for the same track, we toggle between Playing (progress bar) and
 *   Paused ("Paused · Artist" + elapsed time counter).
 * - If a track runs past its known duration without changing, we also mark it Paused.
 */
export async function runWatchMode(rpc, { pollIntervalMs = 1500, debug = false } = {}) {
  console.log(`[watch] Polling SoundCloud notifications every ${pollIntervalMs}ms...`);
  console.log("[watch] Make sure Termux:API is installed and has Notification Access enabled.");

  let state = null;
  let stopped = false;
  let timer = null;

  const pushState = async () => {
    if (!state) return;
    if (state.isPaused) {
      await rpc.setTrack({
        title: state.title,
        artist: state.artist,
        artUrl: state.artUrl,
        paused: true,
        startMs: state.pausedAtMs,
      });
    } else {
      const endMs = state.durationMs ? state.trackStartedAt + state.durationMs : undefined;
      await rpc.setTrack({
        title: state.title,
        artist: state.artist,
        artUrl: state.artUrl,
        paused: false,
        startMs: state.trackStartedAt,
        endMs,
      });
    }
  };

  const tick = async () => {
    if (stopped) return;
    try {
      const notifications = await listNotifications();
      const track = extractSoundCloudTrack(notifications, debug);

      if (track) {
        const sig = `${track.title}:::${track.artist}`;
        const now = Date.now();

        if (!state || state.sig !== sig) {
          // New track detected
          const wasPaused = Boolean(state?.isPaused);
          const meta = await lookupSoundCloudTrack(track.title, track.artist, { debug });
          const durationMs = meta?.durationMs || 0;
          const artUrl = meta?.artUrl || "";

          // If the notification timestamp is already older than the song's duration,
          // or if playback was already paused when switching tracks, stay paused.
          const ageMs = track.whenMs ? Math.max(0, now - track.whenMs) : 0;
          const alreadyStale = durationMs > 0 && ageMs > durationMs + 5000;
          const startPaused = wasPaused || alreadyStale;

          state = {
            sig,
            title: track.title,
            artist: track.artist,
            artUrl,
            durationMs,
            lastWhen: track.when,
            isPaused: startPaused,
            trackStartedAt:
              track.whenMs && ageMs < (durationMs || 600_000) ? track.whenMs : now,
            elapsedBeforePauseMs: 0,
            pausedAtMs: startPaused ? (wasPaused ? now : track.whenMs || now) : 0,
          };

          await pushState();
        } else if (track.when && state.lastWhen && track.when !== state.lastWhen) {
          // Same track, notification timestamp changed -> user tapped Pause or Play
          state.lastWhen = track.when;

          if (!state.isPaused) {
            state.isPaused = true;
            state.elapsedBeforePauseMs = Math.max(
              0,
              Math.min(now - state.trackStartedAt, state.durationMs || Number.MAX_SAFE_INTEGER)
            );
            state.pausedAtMs = now;
          } else {
            state.isPaused = false;
            const resumeOffset =
              state.durationMs && state.elapsedBeforePauseMs >= state.durationMs - 2000
                ? 0
                : state.elapsedBeforePauseMs;
            state.trackStartedAt = now - resumeOffset;
            state.pausedAtMs = 0;
          }

          await pushState();
        } else if (
          !state.isPaused &&
          state.durationMs > 0 &&
          now > state.trackStartedAt + state.durationMs + 3000
        ) {
          // Safety net: song passed its full duration without advancing -> paused/stopped
          state.isPaused = true;
          state.elapsedBeforePauseMs = state.durationMs;
          state.pausedAtMs = now;
          await pushState();
        }
      } else if (state !== null) {
        state = null;
        rpc.clearTrack();
      }
    } catch (err) {
      if (err?.code === "ENOENT") {
        console.error(
          "[watch] 'termux-notification-list' not found. Run: pkg install termux-api (and install the Termux:API app from F-Droid)."
        );
        stopped = true;
        rpc.disconnect();
        process.exit(1);
      }
      console.error("[watch] Poll error:", err?.message || err);
    }

    if (!stopped) {
      timer = setTimeout(tick, pollIntervalMs);
    }
  };

  await tick();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
