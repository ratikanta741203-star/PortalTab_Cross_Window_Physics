/**
 * communication.js — Cross-window messaging + peer discovery (Parts 09–10).
 *
 * Transport: BroadcastChannel("portaltab-sync"). Every message is an
 * envelope { type, senderId, timestamp, payload }.
 *
 * Limitations (inherent to BroadcastChannel — also in the README):
 *   - Same ORIGIN only: both windows must be served from the same scheme,
 *     host and port (Live Server / localhost works; file:// does not pair).
 *   - Same BROWSER/profile: windows in different browsers never see each other.
 *   - Fire-and-forget: no delivery guarantee — hence heartbeats, timeouts,
 *     and (from Part 15) acknowledgements/timeouts for critical transfers.
 *   - Messages are structured-cloned plain data only: no functions/DOM nodes.
 *
 * Discovery (Part 10): on load we broadcast WINDOW_HELLO; every window then
 * broadcasts HEARTBEAT (with its bounds, Part 11) every 500 ms. Receivers
 * keep a registry Map<windowId, {id,lastSeen,bounds}>; a 500 ms sweep removes
 * peers unseen for > 2 s (window closed, crashed, tab suspended, ...).
 * Messages from our own senderId are ignored; the Map makes duplicate
 * entries impossible. Discovery says "a peer EXISTS" — being a physical
 * neighbour is portal.js's separate judgement (Part 12).
 */
"use strict";

window.PortalTab = window.PortalTab || {};

PortalTab.communication = {
  channelName: "portaltab-sync",
  channel: null,
  windowId: null,

  /** All message types this build understands (Part 09). */
  KNOWN_TYPES: ["WINDOW_HELLO", "WINDOW_DISCOVERED", "HEARTBEAT", "WINDOW_GOODBYE", "WINDOW_BOUNDS",
    // Part 15 ownership-transfer protocol
    "BALL_HANDOFF_REQUEST", "BALL_HANDOFF_ACCEPTED", "BALL_HANDOFF_REJECTED",
    "BALL_HANDOFF_COMMITTED", "BALL_HANDOFF_TIMEOUT"],

  HEARTBEAT_MS: 500,       // presence + geometry broadcast cadence (Part 16: 400–500 ms)
  // Part 16 background-tab tolerance: browsers throttle timers in hidden
  // tabs (≥1 s, eventually far worse), so a flat 2 s cutoff would flap
  // healthy peers. 2.5 s absorbs normal throttling while still detecting
  // a genuinely closed/crashed window ~2–3 s after its last heartbeat.
  PEER_TIMEOUT_MS: 2500,
  SWEEP_MS: 500,

  /** Peer registry: windowId → {id, lastSeen, bounds|null}. */
  peers: new Map(),
  _heartbeatTimer: null,
  _sweepTimer: null,
  _discoveredReplied: new Set(),
  _onMessage: null,   // ({type,senderId,timestamp,payload}) => void
  _onPeersChanged: null, // (peersArray) => void

  get supported() {
    return typeof BroadcastChannel !== "undefined";
  },

  /**
   * Strictly validate an incoming envelope before trusting any of it.
   * Rejects non-objects, unknown types, missing/blank sender IDs and
   * non-numeric timestamps — malformed traffic can never crash us or
   * enter the peer registry.
   */
  isValidMessage(msg) {
    return !!msg && typeof msg === "object"
      && typeof msg.type === "string" && this.KNOWN_TYPES.includes(msg.type)
      && typeof msg.senderId === "string" && msg.senderId.length > 0
      && Number.isFinite(msg.timestamp);
  },

  /** Snapshot of current peers as a plain array (defensive copies). */
  getPeers() {
    return [...this.peers.values()].map((p) => ({ ...p }));
  },

  /**
   * Open the channel, announce ourselves, start heartbeat + sweep.
   * @param {string} windowId this window's unique ID
   * @param {{onMessage?:Function, onPeersChanged?:Function}} handlers
   * @returns {boolean} false if BroadcastChannel is unavailable
   */
  init(windowId, handlers = {}) {
    if (!this.supported) {
      console.error("[PortalTab] BroadcastChannel is not available in this browser/origin.");
      return false;
    }
    this.windowId = windowId;
    this._onMessage = handlers.onMessage || null;
    this._onPeersChanged = handlers.onPeersChanged || null;

    try {
      this.channel = new BroadcastChannel(this.channelName);
    } catch (err) {
      console.error("[PortalTab] Failed to open BroadcastChannel:", err);
      return false;
    }
    this.channel.onmessage = (event) => this._receive(event.data);

    this.send("WINDOW_HELLO", { bounds: this._myBounds() });

    this._heartbeatTimer = setInterval(() => {
      this.send("HEARTBEAT", { bounds: this._myBounds() });
    }, this.HEARTBEAT_MS);

    this._sweepTimer = setInterval(() => this._removeStalePeers(), this.SWEEP_MS);
    return true;
  },

  /** Current bounds via window-manager (loaded before this file). */
  _myBounds() {
    const wm = PortalTab.windowManager;
    return wm && wm.getWindowBounds ? wm.getWindowBounds(this.windowId) : null;
  },

  /**
   * Send a typed message. Unknown types are refused so we never emit
   * traffic our own validation would reject on the other side.
   * @returns {boolean} true if posted without throwing
   */
  send(type, payload = {}) {
    if (!this.channel || !this.KNOWN_TYPES.includes(type)) return false;
    try {
      this.channel.postMessage({
        type,
        senderId: this.windowId,
        timestamp: Date.now(),
        payload: payload || {},
      });
      return true;
    } catch (err) {
      console.error("[PortalTab] send failed:", type, err);
      return false;
    }
  },

  /** Incoming-message pipeline: validate → ignore self → update → notify. */
  _receive(data) {
    if (!this.isValidMessage(data)) return;          // Part 09 validation
    if (data.senderId === this.windowId) return;     // never hear ourselves

    const { type, senderId, timestamp, payload } = data;
    const bounds = PortalTab.windowManager && PortalTab.windowManager.isValidBounds(payload && payload.bounds)
      ? payload.bounds
      : null;

    if (type === "WINDOW_GOODBYE") {
      if (this.peers.delete(senderId)) this._notifyPeers();
    } else {
      const isNew = !this.peers.has(senderId);
      this.peers.set(senderId, {
        id: senderId,
        lastSeen: Date.now(),
        bounds: bounds || (this.peers.get(senderId) || {}).bounds || null,
      });
      this._notifyPeers();
      // Greet a newly discovered peer once so it learns about us immediately
      // (its own registry would otherwise wait ≤500 ms for our heartbeat).
      if (type === "WINDOW_HELLO" && isNew && !this._discoveredReplied.has(senderId)) {
        this._discoveredReplied.add(senderId);
        this.send("WINDOW_DISCOVERED", { bounds: this._myBounds() });
      }
    }

    if (this._onMessage) this._onMessage({ type, senderId, timestamp, payload });
  },

  _notifyPeers() {
    if (this._onPeersChanged) this._onPeersChanged(this.getPeers());
  },

  /** Remove peers silent longer than the timeout (Part 10, req. 8). */
  _removeStalePeers() {
    const now = Date.now();
    let changed = false;
    for (const [id, peer] of this.peers) {
      if (now - peer.lastSeen > this.PEER_TIMEOUT_MS) {
        this.peers.delete(id);
        changed = true;
      }
    }
    if (changed) this._notifyPeers();
  },

  /** Broadcast fresh geometry now (window resize / visibility return). */
  broadcastBounds() {
    this.send("WINDOW_BOUNDS", { bounds: this._myBounds() });
  },

  /** Teardown: say goodbye, stop timers, close the channel (Part 09). */
  shutdown() {
    this.send("WINDOW_GOODBYE", {});
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._heartbeatTimer = null;
    this._sweepTimer = null;
    if (this.channel) {
      this.channel.onmessage = null;
      try { this.channel.close(); } catch { /* already closed */ }
      this.channel = null;
    }
    this.peers.clear();
    this._discoveredReplied.clear();
  },
};
