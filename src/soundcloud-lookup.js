const SC_HOME = "https://soundcloud.com";
const SC_API = "https://api-v2.soundcloud.com";
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

let cachedClientId = null;
const trackCache = new Map();

function normalize(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract a fresh public SoundCloud web client_id from soundcloud.com assets.
 */
async function getClientId(debug = false) {
  if (cachedClientId) return cachedClientId;

  const homeRes = await fetch(SC_HOME, { headers: { "User-Agent": UA } });
  if (!homeRes.ok) throw new Error(`SoundCloud home failed (${homeRes.status})`);
  const html = await homeRes.text();

  const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g)].map(
    (m) => m[0]
  );

  // Check from the end first (the app bundle with client_id is usually near the end)
  for (const url of scriptUrls.reverse()) {
    try {
      const jsRes = await fetch(url, { headers: { "User-Agent": UA } });
      if (!jsRes.ok) continue;
      const js = await jsRes.text();
      const match = js.match(/client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']/);
      if (match) {
        cachedClientId = match[1];
        if (debug) console.log(`[sc-lookup] Extracted client_id: ${cachedClientId.slice(0, 6)}...`);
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

  // Slight boost for tracks with artwork and non-zero duration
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

  try {
    const clientId = await getClientId(debug);
    const query = `${artist || ""} ${title || ""}`.trim();
    const url = `${SC_API}/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=5`;

    const res = await fetch(url, { headers: { "User-Agent": UA } });
    if (res.status === 401 || res.status === 403) {
      cachedClientId = null; // force refresh next time
      return null;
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
