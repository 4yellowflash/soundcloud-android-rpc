const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const DISCORD_API = "https://discord.com/api/v9";

/**
 * Minimal Discord Gateway client for Rich Presence (OP 3).
 * Connects lazily when a track starts playing and disconnects after an idle period
 * so you don't need the Discord app open and don't waste battery when idle.
 */
export class DiscordGatewayRPC {
  constructor({
    token,
    appId = "",
    status = "online",
    idleDisconnectMs = 45_000,
    debug = false,
  }) {
    if (!token || token === "your_discord_token_here") {
      throw new Error("Missing DISCORD_TOKEN. Copy .env.example to .env and set DISCORD_TOKEN.");
    }
    this.token = token.trim();
    this.appId = appId.trim();
    this.status = ["online", "idle", "dnd"].includes(status) ? status : "online";
    this.idleDisconnectMs = idleDisconnectMs;
    this.debug = debug;

    this.ws = null;
    this.ready = false;
    this.connecting = false;
    this.seq = null;
    this.heartbeatTimer = null;
    this.idleTimer = null;
    this.reconnectTimer = null;
    this.shouldStayConnected = false;

    this.pendingTrack = null;
    this.currentTrackKey = null;
    this.assetCache = new Map();
  }

  log(...args) {
    if (this.debug) console.log("[gateway]", ...args);
  }

  /**
   * Update Rich Presence with a track object:
   * { title, artist, artUrl?, startMs?, endMs? }
   */
  async setTrack(track) {
    this.clearIdleTimer();
    this.shouldStayConnected = true;

    const trackKey = JSON.stringify([
      track.title,
      track.artist,
      track.artUrl || "",
      Boolean(track.paused),
      track.startMs || 0,
      track.endMs || 0,
    ]);
    if (trackKey === this.currentTrackKey && this.ready) {
      return;
    }

    this.pendingTrack = track;
    this.currentTrackKey = trackKey;

    if (!this.ws && !this.connecting) {
      this.connect();
      return;
    }

    if (this.ready) {
      await this.sendPresence(track);
    }
  }

  /**
   * Clear current activity and schedule a clean disconnect to save battery.
   */
  clearTrack() {
    this.pendingTrack = null;
    this.currentTrackKey = null;

    if (this.ready && this.ws?.readyState === WebSocket.OPEN) {
      this.sendPayload(3, {
        since: 0,
        activities: [],
        status: this.status,
        afk: false,
      });
      console.log("[rpc] Cleared presence");
    }

    if (this.ws && !this.idleTimer) {
      this.idleTimer = setTimeout(() => {
        console.log("[rpc] Idle timeout reached — disconnecting from Discord Gateway");
        this.disconnect();
      }, this.idleDisconnectMs);
    }
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  connect() {
    if (this.connecting || this.ws) return;
    this.connecting = true;
    this.ready = false;
    this.log("Connecting to Discord Gateway...");

    const ws = new WebSocket(GATEWAY_URL);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.log("WebSocket open");
    });

    ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString());
      } catch {
        return;
      }

      if (msg.s !== null && msg.s !== undefined) {
        this.seq = msg.s;
      }

      switch (msg.op) {
        case 10: // Hello
          this.startHeartbeat(msg.d.heartbeat_interval);
          this.identify();
          break;

        case 11: // Heartbeat ACK
          this.log("Heartbeat ACK");
          break;

        case 1: // Server requested immediate heartbeat
          this.sendPayload(1, this.seq);
          break;

        case 0: // Dispatch
          if (msg.t === "READY") {
            this.connecting = false;
            this.ready = true;
            const user = msg.d?.user;
            console.log(
              `[rpc] Connected to Discord as ${user?.username || "unknown"} (status: ${this.status})`
            );
            if (this.pendingTrack) {
              await this.sendPresence(this.pendingTrack);
            }
          }
          break;

        case 7: // Reconnect
          console.log("[rpc] Gateway requested reconnect...");
          this.cleanupSocket();
          this.scheduleReconnect(1500);
          break;

        case 9: // Invalid session
          console.log("[rpc] Invalid session, reconnecting...");
          this.cleanupSocket();
          this.scheduleReconnect(3000);
          break;
      }
    });

    ws.addEventListener("close", (event) => {
      this.log(`WebSocket closed (code=${event.code}, reason=${event.reason || "none"})`);
      const authErrorCodes = new Set([4004, 4010, 4011, 4013, 4014]);
      this.cleanupSocket();

      if (authErrorCodes.has(event.code)) {
        console.error(`[rpc] Fatal Gateway close code ${event.code}. Check your DISCORD_TOKEN.`);
        this.shouldStayConnected = false;
        return;
      }

      if (this.shouldStayConnected) {
        this.scheduleReconnect(5000);
      }
    });

    ws.addEventListener("error", (err) => {
      this.log("WebSocket error:", err?.message || err);
    });
  }

  identify() {
    this.sendPayload(2, {
      token: this.token,
      capabilities: 65,
      properties: {
        os: "iOS",
        browser: "Discord iOS",
        device: "iPhone",
      },
      presence: {
        status: this.status,
        since: 0,
        activities: [],
        afk: false,
      },
    });
  }

  startHeartbeat(intervalMs) {
    this.stopHeartbeat();
    const jitter = Math.floor(intervalMs * Math.random());
    this.heartbeatTimer = setTimeout(() => {
      this.sendPayload(1, this.seq);
      this.heartbeatTimer = setInterval(() => {
        this.sendPayload(1, this.seq);
      }, intervalMs);
    }, jitter);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  scheduleReconnect(delayMs) {
    if (this.reconnectTimer || !this.shouldStayConnected) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldStayConnected) this.connect();
    }, delayMs);
  }

  sendPayload(op, d) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ op, d }));
    }
  }

  /**
   * Proxy an external image URL through Discord's external-assets API so it renders in RPC.
   * Requires DISCORD_APP_ID to be configured.
   */
  async resolveExternalImage(imageUrl) {
    if (!imageUrl || !this.appId) return null;
    if (this.assetCache.has(imageUrl)) {
      return this.assetCache.get(imageUrl);
    }

    try {
      const res = await fetch(`${DISCORD_API}/applications/${this.appId}/external-assets`, {
        method: "POST",
        headers: {
          Authorization: this.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ urls: [imageUrl] }),
      });

      if (!res.ok) {
        this.log(`external-assets failed (${res.status})`);
        return null;
      }

      const data = await res.json();
      const path = data?.[0]?.external_asset_path;
      if (path) {
        const key = path.startsWith("mp:") ? path : `mp:${path}`;
        this.assetCache.set(imageUrl, key);
        return key;
      }
    } catch (err) {
      this.log("external-assets error:", err?.message || err);
    }
    return null;
  }

  async sendPresence(track) {
    const isPaused = Boolean(track.paused);
    const artistText = String(track.artist || "SoundCloud");
    const stateText = isPaused ? `Paused · ${artistText}` : artistText;

    const activity = {
      name: "SoundCloud",
      type: 2, // Listening
      details: String(track.title || "Unknown Track").slice(0, 128),
      state: stateText.slice(0, 128),
    };

    if (this.appId) {
      activity.application_id = this.appId;
    }

    if (isPaused) {
      // Count elapsed time instead of showing a progress bar while paused
      activity.timestamps = {
        start: Math.floor(track.startMs || Date.now()),
      };
    } else if (track.startMs || track.endMs) {
      activity.timestamps = {};
      if (track.startMs) activity.timestamps.start = Math.floor(track.startMs);
      if (track.endMs) activity.timestamps.end = Math.floor(track.endMs);
    }

    if (track.artUrl && this.appId) {
      const largeImage = await this.resolveExternalImage(track.artUrl);
      if (largeImage) {
        activity.assets = {
          large_image: largeImage,
          large_text: isPaused ? "Paused" : track.album || "SoundCloud",
        };
      }
    } else if (track.artUrl && !this.appId && !this._warnedNoAppId) {
      this._warnedNoAppId = true;
      console.log(
        "[rpc] Tip: set DISCORD_APP_ID in .env (free app from discord.com/developers/applications) to display album cover art."
      );
    }

    this.sendPayload(3, {
      since: 0,
      activities: [activity],
      status: this.status,
      afk: false,
    });

    console.log(
      `[rpc] ${isPaused ? "Paused" : "Listening to"}: ${activity.details} — ${artistText}`
    );
  }

  cleanupSocket() {
    this.stopHeartbeat();
    this.ready = false;
    this.connecting = false;
    if (this.ws) {
      try {
        this.ws.close(1000, "client closing");
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  disconnect() {
    this.shouldStayConnected = false;
    this.clearIdleTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ready && this.ws?.readyState === WebSocket.OPEN) {
      this.sendPayload(3, {
        since: 0,
        activities: [],
        status: this.status,
        afk: false,
      });
    }
    this.cleanupSocket();
  }
}
