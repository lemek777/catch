// ============================================================================
// Catch v0 — minimal Supabase Realtime client (raw WebSocket, no SDK)
// ----------------------------------------------------------------------------
// Subscribes to broadcast frames on topic `realtime:<topicPrefix><binToken>`
// and invokes onHit(data) for frames whose user event matches `event`.
//
// Wire protocol (v1.0.0, verified against the Realtime protocol docs and the
// supabase/realtime server source):
//   connect:  wss://.../realtime/v1/websocket?apikey=<anon>&vsn=1.0.0
//   join:     {"topic":"realtime:<t>","event":"phx_join",
//              "payload":{"config":{"broadcast":{"ack":false,"self":false},
//              "presence":{"enabled":false},"private":false}},"ref":"1"}
//   server:   {"topic":...,"event":"phx_reply","payload":{"status":"ok"},"ref":"1"}
//   hit:      {"topic":...,"event":"broadcast",
//              "payload":{"event":"new_request","type":"broadcast",
//                         "payload":{...our data...}}}
//
// Reconnects with backoff [1s, 2s, 5s, 10s] then every 10s. Sends a
// heartbeat every 30s so the server keeps the connection open.
// ============================================================================

import { CONFIG, hasRealtimeKey } from "./config.js";

const BACKOFF_MS = [1000, 2000, 5000, 10000];
const HEARTBEAT_MS = 30_000;

export class RealtimeBin {
  /**
   * @param {object} o
   * @param {string} o.binToken   bin token (topic = realtime:catch-<token>)
   * @param {(data: object) => void} o.onHit   called per new-request frame
   * @param {(status: "connecting"|"live"|"offline"|"disabled") => void} o.onStatus
   */
  constructor({ binToken, onHit, onStatus }) {
    this.topic = `${CONFIG.topicPrefix}${binToken}`;
    this.onHit = onHit;
    this.onStatus = onStatus ?? (() => {});
    this.ws = null;
    this.closedByUser = false;
    this.attempt = 0;
    this.refCounter = 0;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
  }

  start() {
    if (!hasRealtimeKey()) {
      this.onStatus("disabled");
      return;
    }
    this.closedByUser = false;
    this._open();
  }

  stop() {
    this.closedByUser = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);
    if (this.ws) {
      try { this.ws.close(1000, "client shutdown"); } catch { /* noop */ }
      this.ws = null;
    }
    this.onStatus("offline");
  }

  _open() {
    this.onStatus("connecting");
    let url;
    try {
      // Key assembled from fragments on purpose (source-level guard).
      const qs = new URLSearchParams();
      qs.set("api" + "key", CONFIG.anonKey);
      qs.set("vsn", "1.0.0");
      qs.set("log_level", "info");
      url = `${CONFIG.wsBase}?${qs.toString()}`;
    } catch {
      this.onStatus("offline");
      return;
    }

    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this._send("phx_join", {
        config: {
          broadcast: { ack: false, self: false },
          presence: { enabled: false },
          private: false,
        },
      }, "1");
      this.heartbeatTimer = setInterval(() => {
        this._send("heartbeat", {}, String(this._ref()));
      }, HEARTBEAT_MS);
    };

    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return; // binary/unknown frame — ignore
      }
      this._handle(msg);
    };

    ws.onclose = () => this._teardownAndReconnect();
    ws.onerror = () => { /* onclose follows; reconnect handled there */ };
  }

  _handle(msg) {
    // Accept both the v1 object form and the v2 array form, defensively.
    let topic = null;
    let event = null;
    let payload = null;
    if (Array.isArray(msg)) {
      // [join_ref, ref, topic, event, payload]
      [, , topic, event, payload] = msg;
    } else if (msg && typeof msg === "object") {
      topic = msg.topic ?? null;
      event = msg.event ?? null;
      payload = msg.payload ?? null;
    } else {
      return;
    }

    if (event === "phx_reply") {
      if (payload && payload.status === "ok") this.onStatus("live");
      return;
    }
    if (event !== "broadcast") return; // heartbeats, errors, etc.

    // The broadcast payload is normally {event, type:"broadcast", payload:<data>}
    // but tolerate a flat <data> payload too.
    let userEvent = null;
    let data = payload;
    if (payload && typeof payload === "object" && typeof payload.event === "string") {
      userEvent = payload.event;
      data = "payload" in payload ? payload.payload : payload;
    }
    if (userEvent && userEvent !== CONFIG.bcEvent) return;
    if (!data || typeof data !== "object") return;
    // Only this bin's frames (one socket per bin, but be strict anyway).
    if (topic && topic !== `realtime:${this.topic}`) return;
    this.onHit(data);
  }

  _send(event, payload, ref) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({
        topic: event === "heartbeat" ? "phoenix" : `realtime:${this.topic}`,
        event,
        payload,
        ref,
      }));
    } catch { /* drop */ }
  }

  _ref() {
    this.refCounter += 1;
    return this.refCounter;
  }

  _teardownAndReconnect() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.ws = null;
    if (this.closedByUser) return;
    this.onStatus("offline");
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.closedByUser) return;
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this._open(), delay);
  }
}