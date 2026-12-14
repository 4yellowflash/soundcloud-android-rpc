import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";

const SC_MOBILE_HOME = "https://m.soundcloud.com";
const SC_DESKTOP_HOME = "https://soundcloud.com";
const SC_API = "https://api-v2.soundcloud.com";
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; SM-A536E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
const DESKTOP_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const CLIENT_ID_CACHE_PATH = resolve(process.cwd(), ".sc-client-id");

let cachedClientId = null;
const trackCache = new Map();

function normalize(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function loadDiskClientId() {
  try {
    if (existsSync(CLIENT_ID_CACHE_PATH)) {
      const id = readFileSync(CLIENT_ID_CACHE_PATH, "utf8").trim();
      if (/^[a-zA-Z0-9]{32}$/.test(id)) return id;
    }
  } catch {
    // ignore
  }
  return null;
}

function saveDiskClientId(id) {
  try {
    writeFileSync(CLIENT_ID_CACHE_PATH, id, "utf8");
  } catch {
    // ignore
  }
}

function clearClientIdCache() {
  cachedClientId = null;
  try {
    if (existsSync(CLIENT_ID_CACHE_PATH)) unlinkSync(CLIENT_ID_CACHE_PATH);
  } catch {
    // ignore
  }
}

/**
 * Extract a fresh public SoundCloud client_id.
 * Tries m.soundcloud.com first (fast, single HTML request, avoids desktop WAF 202),
 * then falls back to desktop soundcloud.com JS bundles.
 */
async function getClientId(debug = false) {
  if (cachedClientId) return cachedClientId;

  if (process.env.SOUNDCLOUD_CLIENT_ID?.trim()) {
    cachedClientId = process.env.SOUNDCLOUD_CLIENT_ID.trim();
    return cachedClientId;
  }

  const fromDisk = loadDiskClientId();
  if (fromDisk) {
    cachedClientId = fromDisk;
    if (debug) console.log(`[sc-lookup] Loaded cached client_id: ${cachedClientId.slice(0, 6)}...`);
    return cachedClientId;
  }

  // 1. Fast path: m.soundcloud.com embeds "clientId":"..." directly in HTML
  try {
    const res = await fetch(SC_MOBILE_HOME, {
      headers: {
        "User-Agent": MOBILE_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    if (res.ok) {
      const html = await res.text();
      const match = html.match(/["']client_?[iI]d["']\s*:\s*["']([a-zA-Z0-9]{32})["']/);
      if (match) {
        cachedClientId = match[1];
        saveDiskClientId(cachedClientId);
        if (debug) console.log(`[sc-lookup] Extracted client_id (mobile): ${cachedClientId.slice(0, 6)}...`);
        return cachedClientId;
      }
    }
  } catch (err) {
    if (debug) console.log("[sc-lookup] Mobile client_id fetch failed:", err?.message || err);
  }

  // 2. Fallback: desktop soundcloud.com JS bundles
  const homeRes = await fetch(SC_DESKTOP_HOME, { headers: { "User-Agent": DESKTOP_UA } });
  if (!homeRes.ok) throw new Error(`SoundCloud home failed (${homeRes.status})`);
  const html = await homeRes.text();

  const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g)].map(
    (m) => m[0]
  );

  for (const url of scriptUrls.reverse()) {
    try {
      const jsRes = await fetch(url, { headers: { "User-Agent": DESKTOP_UA } });
      if (!jsRes.ok) continue;
      const js = await jsRes.text();
      const match = js.match(/client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']/);
      if (match) {
        cachedClientId = match[1];
        saveDiskClientId(cachedClientId);
        if (debug) console.log(`[sc-lookup] Extracted client_id (desktop): ${cachedClientId.slice(0, 6)}...`);
        return cachedClientId;
      }
    } catch {
      // try next script
    }
  }

  throw new Error("Could not extract SoundCloud client_id");
}

function scoreMatch(candidate, targetTitle, targetArtist) {
  const cTitle = normalize(candidate.title);
  const cArtist = normalize(candidate.user?.username || candidate.publisher_metadata?.artist || "");
  const tTitle = normalize(targetTitle);
  const tArtist = normalize(targetArtist);

  let score = 0;
  if (cTitle === tTitle) score += 100;
  else if (cTitle.includes(tTitle) || tTitle.includes(cTitle)) score += 60;

  if (tArtist && cArtist) {
    if (cArtist === tArtist) score += 50;
    else if (cArtist.includes(tArtist) || tArtist.includes(cArtist)) score += 30;
  }

  if (candidate.artwork_url) score += 5;
  if (candidate.duration > 10_000) score += 5;

  return score;
}

/**
 * Look up a SoundCloud track by title & artist to get cover art URL and duration (ms).
 */
export async function lookupSoundCloudTrack(title, artist, { debug = false } = {}) {
  const cacheKey = `${title}:::${artist}`;
  if (trackCache.has(cacheKey)) {
    return trackCache.get(cacheKey);
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const clientId = await getClientId(debug);
      const query = `${artist || ""} ${title || ""}`.trim();
      const url = `${SC_API}/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=5`;

      const res = await fetch(url, { headers: { "User-Agent": MOBILE_UA } });
      if (res.status === 401 || res.status === 403) {
        clearClientIdCache();
        continue; // retry once with a fresh client_id
      }
      if (!res.ok) return null;

      const data = await res.json();
      const tracks = data?.collection || [];
      if (tracks.length === 0) return null;

      tracks.sort((a, b) => scoreMatch(b, title, artist) - scoreMatch(a, title, artist));
      const best = tracks[0];

      const rawArt = best.artwork_url || best.user?.avatar_url || "";
      const artUrl = rawArt ? rawArt.replace(/-large(\.\w+)$/, "-t500x500$1") : "";
      const durationMs = typeof best.duration === "number" && best.duration > 0 ? best.duration : 0;

      const result = {
        artUrl,
        durationMs,
        permalinkUrl: best.permalink_url || "",
        matchedTitle: best.title || title,
        matchedArtist: best.user?.username || artist,
      };

      if (debug) {
        console.log("[sc-lookup] Matched:", JSON.stringify(result));
      }

      trackCache.set(cacheKey, result);
      return result;
    } catch (err) {
      if (debug) console.log("[sc-lookup] Lookup failed:", err?.message || err);
      return null;
    }
  }

  return null;
}
