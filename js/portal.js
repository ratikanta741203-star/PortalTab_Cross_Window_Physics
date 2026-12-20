/**
 * portal.js — Neighbour detection (Part 12) + crossing detection (Part 13).
 *
 * Discovery (communication.js) answers "which windows exist?".
 * This module answers a different, geometric question: "which peer is
 * physically beside me, sharing an edge I can transfer through?"
 *
 * Horizontal neighbours (mandatory this edition):
 *   RIGHT: peer.x ≈ my right edge (within edgeGapTolerance), and the
 *          vertical overlap of our two rectangles is at least
 *          minOverlapPx AND at least minOverlapRatio of the shorter window.
 *   LEFT:  mirror image.
 * Small Y offsets / different heights are fine — only the SHARED vertical
 * range is a usable portal, and Part 13 checks the ball is inside it.
 * TOP/BOTTOM are classified too (for display/future vertical portals)
 * but do not activate left/right portal edges.
 *
 * If several peers qualify on the same side, the nearest (smallest gap)
 * wins; a near-tie is AMBIGUOUS and yields no portal on that side rather
 * than guessing.
 *
 * Part 13: when the ball reaches an active portal edge inside the shared
 * overlap, checkPortalCrossing() + beginTransfer() freeze it and lock the
 * transfer. The actual state move to the other window is Part 14 — this
 * part deliberately stops at a safe trigger.
 */
"use strict";

window.PortalTab = window.PortalTab || {};

PortalTab.portal = {
  /**edgeGapTolerance: max px gap/overlap between facing edges to still count as adjacent */
  config: {
    edgeGapTolerance: 28,     // px; windows rarely touch pixel-perfectly
    minOverlapPx: 80,         // px of shared vertical edge required
    minOverlapRatio: 0.25,    // …and ≥25% of the shorter window's height
    ambiguityEpsilonPx: 4,    // same-side peers this close in gap = ambiguous
    // Part 15 protocol timings
    requestTimeoutMs: 1200,   // wait for ACCEPTED before retrying REQUEST
    commitTimeoutMs: 1200,    // wait for activation confirm before resending COMMITTED
    maxAttempts: 3,           // REQUEST/COMMITTED retries before timeout handling
    stagedTtlMs: 4000,        // receiver discards a staged ball if COMMITTED never arrives
    processedRegistryMax: 50, // dedup registry cap (oldest evicted)
  },

  /**
   * Part 15 dedup registry: transferId → {ballId, stagedBall, activated}.
   * A repeated REQUEST/COMMITTED for a known transferId is answered from
   * here instead of creating a second ball — that is idempotency.
   */
  processedTransfers: new Map(),

  /** Hooks into app.js (rollback / completion / timeout logging). */
  _hooks: { onTransferFailed: null, onCommitTimeout: null },

  /** Portal visual/state machine: "disconnected" | "searching" | "connected". */
  state: "disconnected",

  /**
   * Part 18: pending transfers keyed by transferId. Different balls may be
   * in flight simultaneously; the SAME ball can have only one (beginTransfer
   * enforces that), which is the per-ball ownership lock.
   */
  pendingTransfers: new Map(),

  /** Legacy convenience: any/first pending transfer (Parts 13–17 code). */
  get pendingTransfer() {
    return this.pendingTransfers.values().next().value || null;
  },

  /** Pending transfer for one ball, or null. */
  pendingForBall(ballId) {
    for (const t of this.pendingTransfers.values()) if (t.ballId === ballId) return t;
    return null;
  },

  /**
   * Classify one peer relative to me, in desktop coordinates.
   * @returns {{direction:string, gap:number, overlapHeight:number,
   *            overlapTop:number, overlapBottom:number, peer:object}}
   *   direction: "RIGHT"|"LEFT"|"TOP"|"BOTTOM"|"NOT_ADJACENT"
   *   gap: signed edge distance (negative = rectangles overlap on that axis)
   */
  classifyNeighbour(my, peerBounds, peerId) {
    const wm = PortalTab.windowManager;
    const vOverlap = wm.verticalOverlap(my, peerBounds);
    const hOverlap = wm.horizontalOverlap(my, peerBounds);
    const minH = Math.min(my.height, peerBounds.height);
    const minW = Math.min(my.width, peerBounds.width);
    const enoughV = vOverlap.height >= this.config.minOverlapPx
      && vOverlap.height >= minH * this.config.minOverlapRatio;
    const enoughH = hOverlap.width >= this.config.minOverlapPx
      && hOverlap.width >= minW * this.config.minOverlapRatio;

    const gapRight = peerBounds.x - (my.x + my.width);
    const gapLeft = my.x - (peerBounds.x + peerBounds.width);
    const gapBottom = peerBounds.y - (my.y + my.height);
    const gapTop = my.y - (peerBounds.y + peerBounds.height);

    let direction = "NOT_ADJACENT";
    let gap = Infinity;
    if (enoughV && Math.abs(gapRight) <= this.config.edgeGapTolerance) {
      direction = "RIGHT"; gap = gapRight;
    } else if (enoughV && Math.abs(gapLeft) <= this.config.edgeGapTolerance) {
      direction = "LEFT"; gap = gapLeft;
    } else if (enoughH && Math.abs(gapBottom) <= this.config.edgeGapTolerance) {
      direction = "BOTTOM"; gap = gapBottom;
    } else if (enoughH && Math.abs(gapTop) <= this.config.edgeGapTolerance) {
      direction = "TOP"; gap = gapTop;
    }

    return {
      direction,
      gap,
      overlapHeight: vOverlap.height,
      overlapTop: vOverlap.top,
      overlapBottom: vOverlap.bottom,
      overlapWidth: hOverlap.width,
      overlapLeft: hOverlap.left,
      overlapRight: hOverlap.right,
      peer: { id: peerId, bounds: peerBounds },
    };
  },

  /**
   * Evaluate all peers and pick the portal for each horizontal side.
   * @param {object} myBounds my desktop bounds
   * @param {Array<{id:string,bounds:object|null,lastSeen:number}>} peers
   * @returns {{left:object|null, right:object|null, state:string,
   *            classifications:object[]}} left/right are classify results
   *            (with .peer) or null; state mirrors the visual HUD state.
   */
  evaluate(myBounds, peers) {
    const classifications = [];
    for (const peer of peers || []) {
      if (!peer || !peer.bounds || !PortalTab.windowManager.isValidBounds(peer.bounds)) continue;
      classifications.push(this.classifyNeighbour(myBounds, peer.bounds, peer.id));
    }

    const pickSide = (side) => {
      const candidates = classifications
        .filter((c) => c.direction === side)
        .sort((a, b) => Math.abs(a.gap) - Math.abs(b.gap));
      if (!candidates.length) return null;
      // Ambiguous: two peers essentially equidistant on the same side.
      if (candidates.length > 1
        && Math.abs(Math.abs(candidates[0].gap) - Math.abs(candidates[1].gap)) <= this.config.ambiguityEpsilonPx) {
        return null;
      }
      return candidates[0];
    };

    const left = pickSide("LEFT");
    const right = pickSide("RIGHT");
    const top = pickSide("TOP");       // Part 18 vertical portals (optional ext.)
    const bottom = pickSide("BOTTOM");
    const state = (left || right || top || bottom) ? "connected"
      : classifications.length || (peers && peers.length) ? "searching"
      : "disconnected";
    this.state = state;
    return { left, right, top, bottom, state, classifications };
  },

  /**
   * Is the ball's desktop Y inside a side's shared portal overlap?
   * Converts the ball's local (canvas) Y into desktop coordinates first —
   * this is the alignment Core of Part 14, previewed here for the check.
   * @param {object} ball ball with local x/y
   * @param {object} myBounds my desktop bounds
   * @param {object|null} sidePortal classify result for that side (or null)
   */
  isBallInPortalOverlap(ball, myBounds, sidePortal) {
    if (!ball || !myBounds || !sidePortal) return false;
    const screenY = myBounds.y + ball.y;
    return screenY >= sidePortal.overlapTop && screenY <= sidePortal.overlapBottom;
  },

  /**
   * Part 13 crossing check (dedicated portal collision function).
   * Called by app.js when physics reports the ball reached a boundary.
   * @param {string} side "left" | "right"
   * @returns {{crossed:boolean, direction:string|null, targetId:string|null}}
   *   crossed=true only with an active peer on that side, the ball inside
   *   the overlap, and no transfer already pending.
   */
  /** Horizontal-overlap twin of isBallInPortalOverlap (Part 18 vertical). */
  isBallInHorizontalOverlap(ball, myBounds, sidePortal) {
    if (!ball || !myBounds || !sidePortal) return false;
    const screenX = myBounds.x + ball.x;
    return screenX >= sidePortal.overlapLeft && screenX <= sidePortal.overlapRight;
  },

  checkPortalCrossing(side, ball, myBounds, portalInfo) {
    // Part 18: lock is PER BALL — other balls may transfer simultaneously.
    if (!ball || this.pendingForBall(ball.id)) return { crossed: false, direction: null, targetId: null };
    const sidePortal = portalInfo ? portalInfo[side] : null;
    const inOverlap = (side === "top" || side === "bottom")
      ? this.isBallInHorizontalOverlap(ball, myBounds, sidePortal)
      : this.isBallInPortalOverlap(ball, myBounds, sidePortal);
    if (!sidePortal || !inOverlap) {
      return { crossed: false, direction: null, targetId: null };
    }
    return { crossed: true, direction: side.toUpperCase(), targetId: sidePortal.peer.id };
  },

  /**
   * Freeze-and-lock a transfer at the edge (Part 13 trigger, kept intact).
   * The source ball becomes INACTIVE before anything is sent — that single
   * fact is what guarantees the ball is never active in two windows at once:
   * the receiver may only activate its copy after the source froze its own
   * and then confirmed via COMMITTED (Part 15).
   * @returns {object|null} the pending transfer record, or null if locked
   */
  beginTransfer(ball, direction, targetId) {
    if (!ball || this.pendingForBall(ball.id)) return null; // per-ball lock (Part 18)
    ball.active = false; // frozen: physics.step() will no longer move it
    const transfer = {
      transferId: crypto.randomUUID(),
      ballId: ball.id,
      direction,
      targetId,
      startedAt: Date.now(),
      stage: "created",       // created → awaiting-ack → awaiting-activation → done
      attempts: 0,
      timer: null,
      requestPayload: null,   // stored verbatim so retries reuse the transferId
    };
    this.pendingTransfers.set(transfer.transferId, transfer);
    return transfer;
  },

  /**
   * Release one transfer's lock+timer, or ALL when called with no id
   * (Reset semantics). Returns the dropped record(s).
   */
  cancelTransfer(transferId = null) {
    if (transferId) {
      const t = this.pendingTransfers.get(transferId);
      if (!t) return null;
      this._clearTimer(t);
      this.pendingTransfers.delete(transferId);
      return t;
    }
    const dropped = [...this.pendingTransfers.values()];
    for (const t of dropped) this._clearTimer(t);
    this.pendingTransfers.clear();
    return dropped;
  },

  /** Abort a transfer (peer vanished); same release semantics as cancel. */
  abortTransfer(transferId = null) {
    return this.cancelTransfer(transferId);
  },

  /* ====================================================================
   * Part 14 — ball state transfer + coordinate mapping
   * ==================================================================== */

  /**
   * Map a ball from source-canvas coordinates into target-canvas
   * coordinates THROUGH desktop space:
   *   screenX = sourceBounds.x + ball.x      screenY = sourceBounds.y + ball.y
   *   targetX = screenX - targetBounds.x     targetY = screenY - targetBounds.y
   * If Window B sits lower than Window A, targetBounds.y is larger, so
   * targetY comes out smaller by exactly that difference — the ball keeps
   * the same desktop height and therefore lines up visually. The result
   * is clamped inside the destination viewport accounting for radius.
   */
  mapBallCoordinates(ballState, sourceBounds, targetBounds) {
    const wm = PortalTab.windowManager;
    const screen = wm.localToScreen({ x: ballState.x, y: ballState.y }, sourceBounds);
    const local = wm.screenToLocal(screen, targetBounds);
    const r = ballState.radius;
    const clamp = (v, max) => (max >= 2 * r
      ? Math.min(Math.max(v, r), max - r)
      : Math.max(r, max / 2));
    return {
      x: clamp(local.x, targetBounds.width),
      y: clamp(local.y, targetBounds.height),
    };
  },

  /**
   * Strictly validate an incoming BALL_HANDOFF_REQUEST payload
   * (Part 14). Anything malformed is rejected before it can stage a ball.
   * @returns {{ok:boolean, reason?:string}}
   */
  validateReceivedBall(payload) {
    const bad = (reason) => ({ ok: false, reason });
    if (!payload || typeof payload !== "object") return bad("payload-not-object");
    for (const key of ["transferId", "ballId", "sourceWindowId", "targetWindowId"]) {
      if (typeof payload[key] !== "string" || !payload[key]) return bad(`missing-${key}`);
    }
    if (payload.targetWindowId !== PortalTab.windowId) return bad("wrong-target");
    const b = payload.ballState;
    if (!b || typeof b !== "object") return bad("missing-ballState");
    for (const key of ["x", "y", "vx", "vy", "radius"]) {
      if (!Number.isFinite(b[key])) return bad(`ballState.${key}-not-finite`);
    }
    if (b.radius <= 0 || b.radius > 200) return bad("ballState.radius-out-of-range");
    if (typeof b.color !== "string" || !b.color) return bad("ballState.color-missing");
    if (!PortalTab.windowManager.isValidBounds(payload.sourceBounds)) return bad("bad-sourceBounds");
    return { ok: true };
  },

  /* ====================================================================
   * Part 15 — ownership protocol (source side)
   * ==================================================================== */

  /**
   * Send BALL_HANDOFF_REQUEST for the frozen ball (Part 14/15).
   * Reuses the Part 13 pending record (and its transferId) when present.
   * Arms the ACK timeout: on expiry the REQUEST is retried with the SAME
   * transferId (receiver dedups), up to maxAttempts, then the app hook
   * rolls the source ball back.
   */
  sendBallHandoff(ball, sourceBounds, targetBounds, targetId, direction) {
    if (!ball || !targetId) return null;
    const transfer = this.pendingForBall(ball.id)
      || this.beginTransfer(ball, direction, targetId);
    if (!transfer) return null;

    transfer.stage = "awaiting-ack";
    transfer.attempts = 1;
    transfer.requestPayload = {
      transferId: transfer.transferId,
      ballId: ball.id,
      sourceWindowId: PortalTab.windowId,
      targetWindowId: targetId,
      ballState: {
        x: ball.x, y: ball.y, vx: ball.vx, vy: ball.vy,
        radius: ball.radius, color: ball.color,
      },
      sourceBounds: { ...sourceBounds },
      targetBoundsAtSend: targetBounds ? { ...targetBounds } : null,
      timestamp: Date.now(),
    };

    PortalTab.communication.send("BALL_HANDOFF_REQUEST", transfer.requestPayload);
    this._armTimer(transfer, () => this._onRequestTimeout(transfer), this.config.requestTimeoutMs);
    return transfer;
  },

  _onRequestTimeout(transfer) {
    if (this.pendingTransfers.get(transfer.transferId) !== transfer || transfer.stage !== "awaiting-ack") return;
    if (transfer.attempts < this.config.maxAttempts) {
      transfer.attempts += 1;
      PortalTab.communication.send("BALL_HANDOFF_REQUEST", transfer.requestPayload);
      this._armTimer(transfer, () => this._onRequestTimeout(transfer), this.config.requestTimeoutMs);
    } else if (this._hooks.onTransferFailed) {
      this._hooks.onTransferFailed(transfer); // app rolls the ball back
    }
  },

  /**
   * Source received ACCEPTED from the target: send COMMITTED (the receiver
   * activates only on this) and arm the activation-confirm timer.
   * Resends of COMMITTED are safe — the receiver dedups by transferId.
   * @returns {boolean} true if this ACCEPTED matched our pending transfer
   */
  markAccepted(transferId, senderId) {
    const t = this.pendingTransfers.get(transferId);
    if (!t || t.targetId !== senderId || t.stage !== "awaiting-ack") return false;
    t.stage = "awaiting-activation";
    PortalTab.communication.send("BALL_HANDOFF_COMMITTED", {
      transferId: t.transferId, ballId: t.ballId,
      sourceWindowId: PortalTab.windowId, targetWindowId: t.targetId,
    });
    this._armTimer(t, () => this._onCommitTimeout(t), this.config.commitTimeoutMs);
    return true;
  },

  _onCommitTimeout(transfer) {
    if (this.pendingTransfers.get(transfer.transferId) !== transfer || transfer.stage !== "awaiting-activation") return;
    if (transfer.attempts < this.config.maxAttempts) {
      transfer.attempts += 1;
      PortalTab.communication.send("BALL_HANDOFF_COMMITTED", {
        transferId: transfer.transferId, ballId: transfer.ballId,
        sourceWindowId: PortalTab.windowId, targetWindowId: transfer.targetId,
      });
      this._armTimer(transfer, () => this._onCommitTimeout(transfer), this.config.commitTimeoutMs);
    } else if (this._hooks.onCommitTimeout) {
      // Ownership is deliberately NOT rolled back here: the receiver may
      // already be active. The source copy stays frozen/inactive (never
      // simultaneously active) until Reset or a later successful transfer.
      this._hooks.onCommitTimeout(transfer);
    }
  },

  /**
   * Receiver confirmed activation (ACCEPTED with activated:true after our
   * COMMITTED): the transfer is complete — release the source lock.
   * app.js then discards its frozen copy.
   * @returns {boolean} true if it matched our pending transfer
   */
  markActivated(transferId, senderId) {
    const t = this.pendingTransfers.get(transferId);
    if (!t || t.targetId !== senderId) return false;
    this.cancelTransfer(transferId);
    return true;
  },

  _armTimer(transfer, fn, ms) {
    this._clearTimer(transfer);
    transfer.timer = setTimeout(fn, ms);
  },

  _clearTimer(transfer) {
    if (transfer && transfer.timer) {
      clearTimeout(transfer.timer);
      transfer.timer = null;
    }
  },

  /** Part 16 teardown: stop every protocol timer. */
  shutdownTimers() {
    for (const t of this.pendingTransfers.values()) this._clearTimer(t);
  },

  /* ====================================================================
   * Part 15 — ownership protocol (receiver side)
   * ==================================================================== */

  /**
   * Process an incoming BALL_HANDOFF_REQUEST (Part 15 receiver steps
   * 5–7): validate → dedup by transferId → ownership check → stage the
   * mapped ball INACTIVE. The caller replies ACCEPTED/REJECTED and only
   * activates on COMMITTED.
   *
   * Repeated REQUEST (retry or network duplicate): the registry answers
   * from the first processing — the same transferId never stages twice.
   *
   * @param {object} payload  REQUEST payload
   * @param {string} senderId envelope sender (must equal payload source)
   * @param {object} ownBounds receiver's CURRENT desktop bounds (fresh —
   *   mapping uses these, not the sender's possibly-stale target snapshot)
   * @param {{ballId:string|null, active:boolean}} localBall local ownership
   * @returns {{action:string, reason?:string, ball?:object, transferId:string}}
   *   action: "accepted" | "resend-accepted" | "resend-activated" | "rejected"
   */
  receiveBallHandoff(payload, senderId, ownBounds, localBall) {
    const transferId = payload && payload.transferId;
    const verdict = this.validateReceivedBall(payload);
    if (!verdict.ok) return { action: "rejected", reason: verdict.reason, transferId };
    if (payload.sourceWindowId !== senderId) {
      return { action: "rejected", reason: "sender-mismatch", transferId };
    }

    const seen = this.processedTransfers.get(transferId);
    if (seen) {
      return { action: seen.activated ? "resend-activated" : "resend-accepted", transferId, ball: seen.stagedBall };
    }

    // Ownership check: we already actively own this exact ball.
    if (localBall && localBall.ballId === payload.ballId && localBall.active) {
      return { action: "rejected", reason: "already-owns-ball", transferId };
    }

    const mapped = this.mapBallCoordinates(payload.ballState, payload.sourceBounds, ownBounds);
    const stagedBall = {
      id: payload.ballId,
      x: mapped.x,
      y: mapped.y,
      radius: payload.ballState.radius,
      vx: payload.ballState.vx,   // velocity + direction preserved exactly
      vy: payload.ballState.vy,
      color: payload.ballState.color,
      active: false,              // inactive until COMMITTED (Part 15)
    };

    this.processedTransfers.set(transferId, {
      ballId: payload.ballId, stagedBall, activated: false, createdAt: Date.now(),
    });
    while (this.processedTransfers.size > this.config.processedRegistryMax) {
      this.processedTransfers.delete(this.processedTransfers.keys().next().value);
    }
    return { action: "accepted", transferId, ball: stagedBall };
  },

  /**
   * Receiver got COMMITTED: activate the staged ball exactly once.
   * A repeated COMMITTED returns "already-activated" (caller re-confirms)
   * instead of spawning a duplicate.
   * @returns {{action:string, ball?:object}}
   */
  commitReceivedBall(transferId) {
    const seen = this.processedTransfers.get(transferId);
    if (!seen) return { action: "unknown-transfer" };
    if (seen.activated) return { action: "already-activated", ball: seen.stagedBall };
    seen.activated = true;
    seen.stagedBall.active = true;
    return { action: "activated", ball: seen.stagedBall };
  },

  /** Forget a staged (never committed) transfer so a retry can re-stage. */
  discardStagedTransfer(transferId) {
    const seen = this.processedTransfers.get(transferId);
    if (seen && !seen.activated) this.processedTransfers.delete(transferId);
  },
};
