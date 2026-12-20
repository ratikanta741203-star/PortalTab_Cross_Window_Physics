/**
 * app.js — Bootstrap, Canvas workspace, loop, interactions, controls, effects.
 *
 * Part 03: full-stage canvas, ResizeObserver sizing, devicePixelRatio scaling.
 * Part 04: ball drawn here; physics.js owns numbers.
 * Part 05: delta-time loop; updatePhysics(dt) separate from render().
 * Part 06: wall collisions visualised (edge glow + debug readout).
 * Part 07: pointer click-and-flick with velocity-preview arrow.
 * Part 08: fully wired controls + debug dashboard.
 * Part 09–13: BroadcastChannel, discovery, geometry, neighbours, crossing.
 * Part 14–15: ball handoff + ownership protocol routing (portal.js decides,
 *             this file mutates the local simulation).
 * Part 16: heartbeat-driven recovery (see refreshPortalHud).
 * Part 17: visual effects — ALL render-only: portal energy flow, trails,
 *          collision particles, portal entry/exit bursts + rings, handoff
 *          direction indicators, staged-ball ghosts. Effects never touch
 *          physics state or ownership.
 * Part 18: multiple balls — sim.balls is a Map<ballId, ball>; each ball is
 *          independently owned/staged/transferred (portal.pendingTransfers
 *          is likewise per-transfer). Vertical (top/bottom) portals reuse
 *          the same protocol. Horizontal handoff is unchanged.
 */
"use strict";

(function initApp() {
  const REQUIRED_MODULES = ["physics", "windowManager", "communication", "portal"];
  const MAX_DPR = 2;
  const GRID_STEP = 36;
  const AXIS_STEP = 100;
  const MAX_DELTA_TIME = 0.05;       // clamp after tab suspension
  const DEFAULT_LAUNCH_SPEED = 420;  // px/s, Launch button
  const DEFAULT_LAUNCH_ANGLE = -35;  // degrees
  const FLICK_SCALE = 2.2;           // px/s per px of drag (× sensitivity)
  const MIN_DRAG_PX = 6;
  const TRAIL_LENGTH = 26;           // per-ball trail points
  const FLASH_MS = 250;              // wall-collision glow duration
  const MAX_BALLS = 6;               // Part 18 hard cap
  const MAX_PARTICLES = 220;         // Part 17 perf cap (oldest evicted)
  const MAX_RINGS = 10;

  /* ---------------- helpers ---------------- */

  function findMissingModules() {
    return REQUIRED_MODULES.filter((n) => !window.PortalTab || !window.PortalTab[n]);
  }

  function shortId(fullId) {
    return fullId && fullId.length > 13 ? `${fullId.slice(0, 8)}…${fullId.slice(-4)}` : fullId;
  }

  function directionLabel(ball) {
    const v = ball.vy < 0 ? "up" : ball.vy > 0 ? "down" : "";
    const h = ball.vx < 0 ? "left" : ball.vx > 0 ? "right" : "";
    const parts = [v, h].filter(Boolean);
    return parts.length ? parts.join("-") : "stationary";
  }

  function initialiseUI() {
    const windowId = crypto.randomUUID();
    PortalTab.windowId = windowId;
    for (const el of [document.getElementById("windowId"), document.getElementById("infoWindowId")]) {
      el.textContent = shortId(windowId);
      el.title = windowId;
    }
  }

  /* ---------------- simulation ---------------- */

  function startSimulation(stageEl, canvas) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    const P = PortalTab.physics;

    const sim = {
      balls: new Map(),          // Part 18: ballId → ball (owned locally)
      trails: new Map(),         // ballId → [{x,y}...]
      stagedBalls: new Map(),    // transferId → {ball, from, at} (Part 15)
      particles: [],             // Part 17 visual-only particles
      rings: [],                 // Part 17 visual-only portal rings
      everSpawned: false,        // initial ball spawns once, never auto-respawns after transfer-out
      paused: false,
      timeScale: 1,
      sensitivity: 1.5,
      trailOn: true,
      particlesOn: true,         // Part 17 toggle
      showCoords: true,
      debugOn: false,
      drag: null,                // {ball,startX,startY,curX,curY}
      portalInfo: null,
      myBounds: null,
      lastCollision: "none",
      fps: 0,
      frameMs: 0,
      deltaMs: 0,
    };

    const wallFlashAt = { left: 0, right: 0, top: 0, bottom: 0 };
    let cssWidth = 0, cssHeight = 0;
    let rafId = null;
    let lastTimestamp = null;
    let fpsWindowStart = 0, fpsFrames = 0;
    let hudCounter = 0;

    /** Primary ball for HUD/controls: the dragged one, else the first owned. */
    function primaryBall() {
      if (sim.drag && sim.balls.has(sim.drag.ball.id)) return sim.drag.ball;
      return sim.balls.values().next().value || null;
    }

    /* ----- Part 17 effects (render-only state) ----- */

    function spawnParticles(x, y, color, count = 10, baseSpeed = 110) {
      if (!sim.particlesOn) return;
      for (let i = 0; i < count; i++) {
        const a = Math.random() * Math.PI * 2;
        const sp = baseSpeed * (0.25 + Math.random() * 0.75);
        const life = 0.35 + Math.random() * 0.5;
        sim.particles.push({
          x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
          life, maxLife: life, size: 1.4 + Math.random() * 1.8, color,
        });
      }
      if (sim.particles.length > MAX_PARTICLES) {
        sim.particles.splice(0, sim.particles.length - MAX_PARTICLES);
      }
    }

    function spawnRing(x, y, color) {
      if (!sim.particlesOn) return;
      sim.rings.push({ x, y, color, age: 0, life: 0.55, maxR: 52 });
      if (sim.rings.length > MAX_RINGS) sim.rings.shift();
    }

    function updateEffects(dt) {
      if (dt <= 0) return;
      for (const p of sim.particles) {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vy += 260 * dt;                    // gentle spark gravity
        const drag = Math.max(0, 1 - 2.4 * dt);
        p.vx *= drag; p.vy *= drag;
        p.life -= dt;
      }
      sim.particles = sim.particles.filter((p) => p.life > 0);
      for (const r of sim.rings) r.age += dt;
      sim.rings = sim.rings.filter((r) => r.age < r.life);
    }

    sim.spawnParticles = spawnParticles;
    sim.spawnRing = spawnRing;

    /* ----- sizing (Part 03) ----- */

    function resizeCanvas() {
      const rect = stageEl.getBoundingClientRect();
      const w = Math.round(rect.width), h = Math.round(rect.height);
      if (w === cssWidth && h === cssHeight) return;
      cssWidth = w; cssHeight = h;
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const b of sim.balls.values()) P.clampInside(b, cssWidth, cssHeight);
      for (const s of sim.stagedBalls.values()) P.clampInside(s.ball, cssWidth, cssHeight);
    }

    /* ----- ball management (Part 18) ----- */

    function addBall(ball) {
      sim.balls.set(ball.id, ball);
      sim.trails.set(ball.id, []);
      sim.everSpawned = true;
      return ball;
    }

    function removeBall(ballId) {
      sim.balls.delete(ballId);
      sim.trails.delete(ballId);
    }

    /** Spawn an extra ball (Part 18), or null when at the cap. */
    sim.spawnBall = function spawnBall() {
      if (cssWidth <= 0 || sim.balls.size >= MAX_BALLS) return null;
      const n = sim.balls.size;
      const ball = P.createBall(cssWidth, cssHeight);
      ball.x = Math.min(Math.max(ball.x + (n - 1) * 36, ball.radius + 24), Math.max(ball.radius + 24, cssWidth - ball.radius - 24));
      ball.y = Math.min(Math.max(ball.y + (n % 3 - 1) * 44, ball.radius + 24), Math.max(ball.radius + 24, cssHeight - ball.radius - 24));
      const a = ((-35 - n * 28) * Math.PI) / 180;
      const sp = 240 + n * 60;
      P.launch(ball, Math.cos(a) * sp, Math.sin(a) * sp);
      return addBall(ball);
    };

    /** Reactivate a frozen ball bouncing away from the given direction. */
    sim.rollbackBall = function rollbackBall(ball, direction) {
      if (!ball) return;
      ball.active = true;
      if (direction === "RIGHT") ball.vx = -Math.abs(ball.vx);
      else if (direction === "LEFT") ball.vx = Math.abs(ball.vx);
      else if (direction === "BOTTOM") ball.vy = -Math.abs(ball.vy);
      else if (direction === "TOP") ball.vy = Math.abs(ball.vy);
    };

    /* ----- physics (Part 05; per ball in Part 18) ----- */

    function updatePhysics(dt) {
      if (!sim.everSpawned && sim.balls.size === 0) {
        if (cssWidth > 0) addBall(P.createBall(cssWidth, cssHeight));
        else return;
      }
      const portal = PortalTab.portal;

      for (const ball of [...sim.balls.values()]) {
        // Portal edges open only with a valid peer + ball in overlap,
        // and never for a ball already transferring (per-ball lock).
        let edges = {};
        if (portal && sim.portalInfo && !portal.pendingForBall(ball.id)) {
          sim.myBounds = PortalTab.windowManager.getWindowBounds(PortalTab.windowId);
          const info = sim.portalInfo;
          edges = {
            openLeft: !!info.left && portal.isBallInPortalOverlap(ball, sim.myBounds, info.left),
            openRight: !!info.right && portal.isBallInPortalOverlap(ball, sim.myBounds, info.right),
            openTop: !!info.top && portal.isBallInHorizontalOverlap(ball, sim.myBounds, info.top),
            openBottom: !!info.bottom && portal.isBallInHorizontalOverlap(ball, sim.myBounds, info.bottom),
          };
        }

        const collisions = P.step(ball, dt, cssWidth, cssHeight, edges);
        if (!collisions.length) {
          // trail bookkeeping below
        } else {
          const portalHit = collisions.find((c) => c.startsWith("portal-"));
          if (portalHit) {
            const side = portalHit.slice("portal-".length);
            wallFlashAt[side] = performance.now();
            spawnParticles(ball.x, ball.y, ball.color, 14, 130); // exit burst
            spawnRing(ball.x, ball.y, ball.color);
            const check = portal.checkPortalCrossing(side, ball, sim.myBounds, sim.portalInfo);
            if (check.crossed) {
              const transfer = portal.beginTransfer(ball, check.direction, check.targetId);
              if (transfer) {
                sim.lastCollision = `portal-${side} → handoff ${shortId(transfer.transferId)}`;
                const chip = document.getElementById("workspace-status");
                if (chip) chip.textContent = `Handing ball off ${check.direction}… (frozen until the peer confirms)`;
                const sideInfo = sim.portalInfo[side];
                portal.sendBallHandoff(ball, sim.myBounds, sideInfo && sideInfo.peer.bounds, check.targetId, check.direction);
              }
            }
          } else {
            sim.lastCollision = collisions.join(", ");
            const now = performance.now();
            for (const wall of collisions) if (wall in wallFlashAt) wallFlashAt[wall] = now;
            spawnParticles(ball.x, ball.y, ball.color, 6, 80); // collision sparks
          }
        }

        if (sim.trailOn && ball.active && P.speedOf(ball) > 0) {
          const trail = sim.trails.get(ball.id);
          if (trail) {
            trail.push({ x: ball.x, y: ball.y });
            if (trail.length > TRAIL_LENGTH) trail.shift();
          }
        }
      }
    }

    /* ----- rendering (Part 17 effects live here only) ----- */

    function drawGrid(now) {
      ctx.save();
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(57, 255, 136, 0.07)";
      ctx.beginPath();
      for (let x = GRID_STEP; x < cssWidth; x += GRID_STEP) { ctx.moveTo(x, 0); ctx.lineTo(x, cssHeight); }
      for (let y = GRID_STEP; y < cssHeight; y += GRID_STEP) { ctx.moveTo(0, y); ctx.lineTo(cssWidth, y); }
      ctx.stroke();

      if (sim.showCoords) {
        ctx.fillStyle = "rgba(139, 155, 144, 0.9)";
        ctx.font = "10px system-ui, sans-serif";
        ctx.strokeStyle = "rgba(139, 155, 144, 0.35)";
        ctx.beginPath();
        for (let x = AXIS_STEP; x < cssWidth; x += AXIS_STEP) {
          ctx.moveTo(x, 0); ctx.lineTo(x, 6); ctx.fillText(String(x), x + 3, 12);
        }
        for (let y = AXIS_STEP; y < cssHeight; y += AXIS_STEP) {
          ctx.moveTo(0, y); ctx.lineTo(6, y); ctx.fillText(String(y), 8, y - 4);
        }
        ctx.stroke();
        ctx.fillText("(0,0)", 8, 12);
      }

      // Portal edges (Part 12/17): connected = glowing flowing energy,
      // searching = pulsing dashed, disconnected = grey solid wall.
      const info = sim.portalInfo;
      const drawSide = (side, x1, y1, x2, y2) => {
        ctx.beginPath();
        ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
        if (info && info[side]) {
          ctx.strokeStyle = "#39FF88";
          ctx.lineWidth = 3;
          ctx.shadowColor = "#39FF88"; ctx.shadowBlur = 14;
          ctx.setLineDash([12, 7]);
          ctx.lineDashOffset = (side === "left" || side === "top") ? now / 45 : -now / 45;
        } else if (info && info.state === "searching") {
          const pulse = 0.35 + 0.3 * Math.sin(now / 280);
          ctx.strokeStyle = `rgba(57, 255, 136, ${pulse.toFixed(3)})`;
          ctx.lineWidth = 2;
          ctx.shadowBlur = 0;
          ctx.setLineDash([8, 6]);
          ctx.lineDashOffset = 0;
        } else {
          ctx.strokeStyle = "rgba(139, 155, 144, 0.55)";
          ctx.lineWidth = 2;
          ctx.shadowBlur = 0;
          ctx.setLineDash([]);
          ctx.lineDashOffset = 0;
        }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineDashOffset = 0;
        ctx.shadowBlur = 0;
      };
      drawSide("left", 1, 0, 1, cssHeight);
      drawSide("right", cssWidth - 1, 0, cssWidth - 1, cssHeight);
      drawSide("top", 0, 1, cssWidth, 1);
      drawSide("bottom", 0, cssHeight - 1, cssWidth, cssHeight - 1);
      ctx.restore();
    }

    function drawWallFlashes(now) {
      ctx.save();
      ctx.shadowColor = "#39FF88";
      ctx.lineWidth = 4;
      for (const wall of ["left", "right", "top", "bottom"]) {
        const age = now - wallFlashAt[wall];
        if (age < 0 || age > FLASH_MS) continue;
        ctx.strokeStyle = `rgba(57, 255, 136, ${0.85 * (1 - age / FLASH_MS)})`;
        ctx.shadowBlur = 16;
        ctx.beginPath();
        if (wall === "left") { ctx.moveTo(2, 0); ctx.lineTo(2, cssHeight); }
        if (wall === "right") { ctx.moveTo(cssWidth - 2, 0); ctx.lineTo(cssWidth - 2, cssHeight); }
        if (wall === "top") { ctx.moveTo(0, 2); ctx.lineTo(cssWidth, 2); }
        if (wall === "bottom") { ctx.moveTo(0, cssHeight - 2); ctx.lineTo(cssWidth, cssHeight - 2); }
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawTrails() {
      if (!sim.trailOn) return;
      ctx.save();
      for (const ball of sim.balls.values()) {
        const trail = sim.trails.get(ball.id);
        if (!trail || trail.length < 2) continue;
        for (let i = 0; i < trail.length; i++) {
          const p = trail[i];
          const t = i / trail.length;
          ctx.fillStyle = `rgba(57, 255, 136, ${(0.28 * t).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, ball.radius * (0.35 + 0.55 * t), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    function drawBallShape(ball, alpha) {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.shadowColor = ball.color;
      ctx.shadowBlur = 18;
      ctx.fillStyle = ball.color;
      ctx.beginPath(); ctx.arc(ball.x, ball.y, ball.radius, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
      ctx.beginPath(); ctx.arc(ball.x, ball.y, ball.radius * 0.38, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    function drawBalls() {
      for (const ball of sim.balls.values()) drawBallShape(ball, ball.active ? 1 : 0.45);
    }

    /** Incoming staged balls: pulsing dashed ghosts until COMMITTED. */
    function drawStagedGhosts(now) {
      const pulse = 0.55 + 0.35 * Math.sin(now / 180);
      for (const staged of sim.stagedBalls.values()) {
        const b = staged.ball;
        ctx.save();
        ctx.strokeStyle = `rgba(57, 255, 136, ${pulse.toFixed(3)})`;
        ctx.fillStyle = "rgba(57, 255, 136, 0.18)";
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.beginPath(); ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.restore();
      }
    }

    /** Direction arrow at each frozen ball while its handoff is pending. */
    function drawHandoffIndicators(now) {
      const arrows = { RIGHT: "→", LEFT: "←", BOTTOM: "↓", TOP: "↑" };
      ctx.save();
      ctx.font = "bold 20px system-ui, sans-serif";
      ctx.textAlign = "center";
      for (const t of PortalTab.portal.pendingTransfers.values()) {
        const ball = sim.balls.get(t.ballId);
        if (!ball) continue;
        const bob = Math.sin(now / 200) * 3;
        let ax = ball.x, ay = ball.y - ball.radius - 18;
        if (t.direction === "RIGHT") { ax = ball.x + bob; }
        if (t.direction === "LEFT") { ax = ball.x - bob; }
        if (t.direction === "TOP") { ay = ball.y - ball.radius - 18 - bob; }
        if (t.direction === "BOTTOM") { ay = ball.y + ball.radius + 26 + bob; }
        ctx.shadowColor = "#39FF88"; ctx.shadowBlur = 12;
        ctx.fillStyle = "#39FF88";
        ctx.fillText(arrows[t.direction] || "→", ax, ay);
        ctx.font = "9px system-ui, sans-serif";
        ctx.fillText("HANDOFF", ax, ay - 14);
        ctx.font = "bold 20px system-ui, sans-serif";
      }
      ctx.restore();
    }

    function drawParticles() {
      ctx.save();
      for (const p of sim.particles) {
        ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    function drawRings() {
      ctx.save();
      for (const r of sim.rings) {
        const t = r.age / r.life;
        const radius = r.maxR * (1 - (1 - t) * (1 - t)); // ease-out expansion
        ctx.globalAlpha = 1 - t;
        ctx.strokeStyle = r.color;
        ctx.lineWidth = 2.5;
        ctx.shadowColor = r.color; ctx.shadowBlur = 10;
        ctx.beginPath(); ctx.arc(r.x, r.y, radius, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.restore();
    }

    function drawDragArrow() {
      if (!sim.drag || !sim.balls.has(sim.drag.ball.id)) return;
      const b = sim.drag.ball;
      if (!b.active) return;
      const dx = sim.drag.startX - sim.drag.curX;
      const dy = sim.drag.startY - sim.drag.curY;
      const dragLen = Math.hypot(dx, dy);
      if (dragLen < 1) return;
      const speed = Math.min(
        Math.max(dragLen * sim.sensitivity * FLICK_SCALE, P.config.minLaunchSpeed),
        P.config.maxLaunchSpeed,
      );
      const ux = dx / dragLen, uy = dy / dragLen;
      const len = Math.min(180, 40 + speed * 0.22);
      const tipX = b.x + ux * (b.radius + len);
      const tipY = b.y + uy * (b.radius + len);
      ctx.save();
      ctx.strokeStyle = "#39FF88";
      ctx.fillStyle = "#39FF88";
      ctx.lineWidth = 3;
      ctx.shadowColor = "#39FF88"; ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(b.x + ux * b.radius, b.y + uy * b.radius);
      ctx.lineTo(tipX, tipY);
      ctx.stroke();
      const a = Math.atan2(tipY - b.y, tipX - b.x);
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(tipX - 12 * Math.cos(a - 0.42), tipY - 12 * Math.sin(a - 0.42));
      ctx.lineTo(tipX - 12 * Math.cos(a + 0.42), tipY - 12 * Math.sin(a + 0.42));
      ctx.closePath(); ctx.fill();
      ctx.font = "12px system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.fillText(`${Math.round(speed)} px/s`, tipX + 10, tipY - 8);
      ctx.restore();
    }

    function render(now) {
      ctx.clearRect(0, 0, cssWidth, cssHeight);
      drawGrid(now);
      drawWallFlashes(now);
      drawTrails();
      drawStagedGhosts(now);
      drawBalls();
      drawParticles();
      drawRings();
      drawHandoffIndicators(now);
      drawDragArrow();
    }

    /* ----- HUD ----- */

    function setText(id, value) {
      const el = document.getElementById(id);
      if (el) el.textContent = value;
    }

    function syncSpawnButton() {
      const btn = document.getElementById("spawnBallBtn");
      if (btn) btn.disabled = sim.balls.size >= MAX_BALLS;
    }

    function updateHud() {
      setText("infoBallCount", `${sim.balls.size} / ${MAX_BALLS}`);
      syncSpawnButton();
      const b = primaryBall();
      if (!b) {
        setText("infoBallCoords", "— (no ball here)");
        setText("infoBallVelocity", "—");
        setText("infoBallDirection", "—");
        const fpsEl = document.getElementById("infoFps");
        if (fpsEl) fpsEl.innerHTML = `${Math.round(sim.fps)} <small>(${sim.frameMs.toFixed(1)} ms)</small>`;
        if (sim.debugOn) {
          setText("dbgOwner", "peer window / none");
          setText("dbgSimState", sim.paused ? "paused" : "running (no ball here)");
        }
        return;
      }
      if (sim.debugOn) {
        const pending = PortalTab.portal.pendingForBall(b.id);
        setText("dbgOwner", pending
          ? `in transit → ${shortId(pending.targetId)}`
          : b.active ? `this window (${sim.balls.size} ball(s))` : "frozen (transfer)");
      }
      setText("infoBallCoords", `${Math.round(b.x)} , ${Math.round(b.y)}`);
      setText("infoBallVelocity", `${Math.round(b.vx)} , ${Math.round(b.vy)} px/s`);
      setText("infoBallDirection", directionLabel(b));
      const fpsEl = document.getElementById("infoFps");
      if (fpsEl) fpsEl.innerHTML = `${Math.round(sim.fps)} <small>(${sim.frameMs.toFixed(1)} ms)</small>`;
      if (sim.debugOn) {
        setText("dbgBallId", shortId(b.id));
        document.getElementById("dbgBallId").title = b.id;
        setText("dbgPos", `${b.x.toFixed(1)} , ${b.y.toFixed(1)}`);
        setText("dbgVel", `${b.vx.toFixed(1)} , ${b.vy.toFixed(1)} px/s`);
        setText("dbgSpeed", `${Math.round(P.speedOf(b))} px/s`);
        setText("dbgFps", `${Math.round(sim.fps)}`);
        setText("dbgFrameTime", `${sim.frameMs.toFixed(2)} ms`);
        setText("dbgDt", `${sim.deltaMs.toFixed(2)} ms`);
        setText("dbgCollision", sim.lastCollision);
        setText("dbgSimState", sim.paused ? "paused" : `running (×${sim.timeScale.toFixed(2)})`);
      }
    }

    /* ----- main loop ----- */

    function frame(timestamp) {
      rafId = null;
      let dt = 0;
      if (lastTimestamp !== null) dt = Math.min((timestamp - lastTimestamp) / 1000, MAX_DELTA_TIME);
      lastTimestamp = timestamp;
      sim.deltaMs = dt * 1000;

      if (fpsWindowStart === 0) fpsWindowStart = timestamp;
      fpsFrames++;
      const elapsed = timestamp - fpsWindowStart;
      if (elapsed >= 500) {
        sim.fps = (fpsFrames * 1000) / elapsed;
        sim.frameMs = elapsed / fpsFrames;
        fpsWindowStart = timestamp;
        fpsFrames = 0;
      }

      if (cssWidth > 0 && cssHeight > 0) {
        if (!sim.paused) updatePhysics(dt * sim.timeScale);
        else if (!sim.everSpawned) addBall(P.createBall(cssWidth, cssHeight));
        updateEffects(dt); // visual only; runs even while paused balls freeze
        render(timestamp);
        if (++hudCounter % 6 === 0) updateHud();
      }
      startLoop();
    }

    function startLoop() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(frame);
    }

    function onVisibilityChange() {
      if (!document.hidden) lastTimestamp = null;
    }

    /* ----- click-and-flick (nearest ball) ----- */

    function pointerPosition(e) {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    function onPointerDown(e) {
      if (sim.paused) return;
      const p = pointerPosition(e);
      let best = null, bestDist = Infinity;
      for (const ball of sim.balls.values()) {
        if (!ball.active) continue;
        const d = Math.hypot(p.x - ball.x, p.y - ball.y);
        if (d <= ball.radius + 12 && d < bestDist) { best = ball; bestDist = d; }
      }
      if (!best) return;
      sim.drag = { ball: best, startX: p.x, startY: p.y, curX: p.x, curY: p.y };
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = "grabbing";
    }

    function onPointerMove(e) {
      if (!sim.drag) return;
      const p = pointerPosition(e);
      sim.drag.curX = p.x;
      sim.drag.curY = p.y;
    }

    function endDrag(commitLaunch) {
      if (!sim.drag) return;
      const drag = sim.drag;
      sim.drag = null;
      canvas.style.cursor = "grab";
      if (!commitLaunch || sim.paused || !drag.ball.active) return;
      const dx = drag.startX - drag.curX;
      const dy = drag.startY - drag.curY;
      if (Math.hypot(dx, dy) < MIN_DRAG_PX) return;
      P.launch(drag.ball, dx * sim.sensitivity * FLICK_SCALE, dy * sim.sensitivity * FLICK_SCALE);
    }

    function onPointerUp() { endDrag(true); }
    function onPointerCancel() { endDrag(false); }

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerCancel);

    /* ----- public sim actions ----- */

    sim.resetBall = function resetBall() {
      if (cssWidth <= 0 || cssHeight <= 0) return;
      const portal = PortalTab.portal;
      if (portal) {
        portal.cancelTransfer(); // all pending (Part 18)
        for (const tid of sim.stagedBalls.keys()) portal.discardStagedTransfer(tid);
      }
      sim.stagedBalls.clear();
      const primary = primaryBall();
      const radius = primary ? primary.radius : 14;
      if (primary) removeBall(primary.id);
      const ball = P.createBall(cssWidth, cssHeight);
      ball.radius = radius;
      addBall(ball);
      sim.lastCollision = "none";
      sim.drag = null;
      updateHud();
    };

    sim.launchDefault = function launchDefault() {
      if (sim.paused) return;
      let ball = primaryBall();
      if (!ball) { ball = sim.spawnBall() || (() => { sim.resetBall(); return primaryBall(); })(); }
      if (!ball || !ball.active) return;
      const a = (DEFAULT_LAUNCH_ANGLE * Math.PI) / 180;
      P.launch(ball, Math.cos(a) * DEFAULT_LAUNCH_SPEED, Math.sin(a) * DEFAULT_LAUNCH_SPEED);
    };

    sim.setPaused = function setPaused(paused) {
      sim.paused = paused;
      if (paused) sim.drag = null;
      syncPauseUi();
      updateHud();
    };

    /* ----- Part 15 hooks ----- */

    if (PortalTab.portal) {
      PortalTab.portal._hooks.onTransferFailed = (transfer) => {
        PortalTab.communication.send("BALL_HANDOFF_TIMEOUT", {
          transferId: transfer.transferId, ballId: transfer.ballId,
          sourceWindowId: PortalTab.windowId, targetWindowId: transfer.targetId,
          reason: "ack-timeout",
        });
        PortalTab.portal.cancelTransfer(transfer.transferId);
        sim.rollbackBall(sim.balls.get(transfer.ballId), transfer.direction);
        sim.lastCollision = "handoff timeout → rolled back";
        const chip = document.getElementById("workspace-status");
        if (chip) chip.textContent = "Handoff timed out — ball bounced back (safe rollback).";
        updateHud();
      };
      PortalTab.portal._hooks.onCommitTimeout = (transfer) => {
        sim.lastCollision = "commit unconfirmed — source frozen";
        const chip = document.getElementById("workspace-status");
        if (chip) chip.textContent = "Handoff commit unconfirmed — source ball held frozen; press Reset to recover.";
        console.warn("[PortalTab] Commit unconfirmed:", transfer.transferId);
        updateHud();
      };
    }

    /* ----- start ----- */

    const observer = new ResizeObserver(() => resizeCanvas());
    observer.observe(stageEl);
    resizeCanvas();
    document.addEventListener("visibilitychange", onVisibilityChange);
    startLoop();

    return {
      sim,
      getSize: () => ({ width: cssWidth, height: cssHeight }),
      cleanup() {
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = null;
        observer.disconnect();
        document.removeEventListener("visibilitychange", onVisibilityChange);
        canvas.removeEventListener("pointerdown", onPointerDown);
        canvas.removeEventListener("pointermove", onPointerMove);
        canvas.removeEventListener("pointerup", onPointerUp);
        canvas.removeEventListener("pointercancel", onPointerCancel);
        sim.particles.length = 0;
        sim.rings.length = 0;
      },
    };
  }

  /* ---------------- controls ---------------- */

  let simHandle = null;

  function syncPauseUi() {
    const btn = document.getElementById("pauseBtn");
    const paused = simHandle && simHandle.sim.paused;
    btn.textContent = paused ? "▶ Resume" : "⏸ Pause";
    btn.setAttribute("aria-pressed", String(paused));
    setPhysicsStateText();
  }

  function setPhysicsStateText() {
    if (!simHandle) return;
    const s = simHandle.sim;
    document.getElementById("infoPhysicsState").textContent = s.paused
      ? `Paused (×${s.timeScale.toFixed(2)} armed)`
      : `Running (×${s.timeScale.toFixed(2)})`;
  }

  function bindControls() {
    const sim = simHandle.sim;
    const P = PortalTab.physics;
    const $ = (id) => document.getElementById(id);

    $("launchBtn").addEventListener("click", () => simHandle.sim.launchDefault());
    $("resetBtn").addEventListener("click", () => simHandle.sim.resetBall());
    $("spawnBallBtn").addEventListener("click", () => { sim.spawnBall(); });
    $("pauseBtn").addEventListener("click", () => simHandle.sim.setPaused(!sim.paused));

    $("speedSlider").addEventListener("input", (e) => {
      sim.timeScale = Number(e.target.value);
      $("speedOutput").textContent = `${sim.timeScale.toFixed(2)}×`;
      setPhysicsStateText();
    });

    // Ball size applies to the primary ball (Part 18).
    $("radiusSlider").addEventListener("input", (e) => {
      const ball = sim.balls.values().next().value;
      if (!ball) return;
      ball.radius = Number(e.target.value);
      $("radiusOutput").textContent = `${ball.radius}px`;
      const { width, height } = simHandle.getSize();
      P.clampInside(ball, width, height);
    });

    $("sensitivitySlider").addEventListener("input", (e) => {
      sim.sensitivity = Number(e.target.value);
      $("sensitivityOutput").textContent = `${sim.sensitivity.toFixed(2)}×`;
    });

    $("trailToggle").addEventListener("change", (e) => {
      sim.trailOn = e.target.checked;
      if (!sim.trailOn) for (const t of sim.trails.values()) t.length = 0;
    });

    $("particlesToggle").addEventListener("change", (e) => {
      sim.particlesOn = e.target.checked;
      if (!sim.particlesOn) { sim.particles.length = 0; sim.rings.length = 0; }
    });

    $("coordsToggle").addEventListener("change", (e) => {
      sim.showCoords = e.target.checked;
      $("ballInfoSection").hidden = !sim.showCoords;
    });

    $("debugToggle").addEventListener("change", (e) => {
      sim.debugOn = e.target.checked;
      $("debugPanel").hidden = !sim.debugOn;
    });

    window.addEventListener("keydown", (e) => {
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      if (e.code === "Space") { e.preventDefault(); simHandle.sim.setPaused(!sim.paused); }
      else if (e.code === "KeyR") simHandle.sim.resetBall();
      else if (e.code === "KeyL") simHandle.sim.launchDefault();
      else if (e.code === "KeyB") simHandle.sim.spawnBall();
      else if (e.code === "KeyD") {
        const box = $("debugToggle");
        box.checked = !box.checked;
        box.dispatchEvent(new Event("change"));
      }
    });
  }

  /* ---------------- communication HUD + protocol routing ---------------- */

  let commStarted = false;
  let portalTimer = null;

  function logMessage(entry) {
    const list = document.getElementById("messageLog");
    if (!list) return;
    const placeholder = list.querySelector(".is-empty");
    if (placeholder) placeholder.remove();
    const li = document.createElement("li");
    const time = new Date(entry.timestamp).toLocaleTimeString([], { hour12: false });
    li.textContent = `${time}  ${entry.type}  ← ${shortId(entry.senderId)}`;
    list.prepend(li);
    while (list.children.length > 40) list.lastChild.remove();
  }

  function routeHandoffMessage(entry) {
    if (!simHandle) return;
    const sim = simHandle.sim;
    const portal = PortalTab.portal;
    const comm = PortalTab.communication;
    const payload = entry.payload || {};
    const reply = (type, extra = {}) => comm.send(type, {
      sourceWindowId: PortalTab.windowId, ...extra,
    });

    switch (entry.type) {
      case "BALL_HANDOFF_REQUEST": {
        const ownBounds = PortalTab.windowManager.getWindowBounds(PortalTab.windowId);
        const existing = payload.ballId ? sim.balls.get(payload.ballId) : null;
        const decision = portal.receiveBallHandoff(payload, entry.senderId, ownBounds, {
          ballId: existing ? existing.id : null,
          active: !!(existing && existing.active),
        });
        if (decision.action === "accepted" || decision.action === "resend-accepted") {
          if (decision.ball && !sim.stagedBalls.has(decision.transferId)) {
            sim.stagedBalls.set(decision.transferId, {
              ball: decision.ball, from: entry.senderId, at: Date.now(),
            });
          }
          reply("BALL_HANDOFF_ACCEPTED", {
            transferId: decision.transferId, ballId: payload.ballId,
            targetWindowId: entry.senderId,
          });
        } else if (decision.action === "resend-activated") {
          reply("BALL_HANDOFF_ACCEPTED", {
            transferId: decision.transferId, ballId: payload.ballId,
            targetWindowId: entry.senderId, activated: true,
          });
        } else {
          reply("BALL_HANDOFF_REJECTED", {
            transferId: decision.transferId, ballId: payload.ballId,
            targetWindowId: entry.senderId, reason: decision.reason || "rejected",
          });
        }
        break;
      }

      case "BALL_HANDOFF_ACCEPTED": {
        if (payload.activated) {
          if (portal.markActivated(payload.transferId, entry.senderId)) {
            const gone = sim.balls.get(payload.ballId);
            if (gone) {
              sim.spawnParticles(gone.x, gone.y, gone.color, 16, 140); // exit burst
              sim.spawnRing(gone.x, gone.y, gone.color);
            }
            sim.balls.delete(payload.ballId);
            sim.trails.delete(payload.ballId);
            const chip = document.getElementById("workspace-status");
            if (chip) chip.textContent = "Ball transferred — it lives in the peer window now.";
          }
        } else {
          portal.markAccepted(payload.transferId, entry.senderId);
        }
        break;
      }

      case "BALL_HANDOFF_REJECTED": {
        const pending = portal.pendingTransfers.get(payload.transferId);
        if (pending) {
          portal.cancelTransfer(pending.transferId);
          sim.rollbackBall(sim.balls.get(pending.ballId), pending.direction);
          sim.lastCollision = `handoff rejected (${payload.reason || "?"}) → rolled back`;
        }
        break;
      }

      case "BALL_HANDOFF_COMMITTED": {
        const result = portal.commitReceivedBall(payload.transferId);
        if (result.action === "activated" && result.ball) {
          const ball = result.ball;
          sim.balls.set(ball.id, ball);
          sim.trails.set(ball.id, []);
          sim.stagedBalls.delete(payload.transferId);
          sim.lastCollision = "received via portal";
          sim.spawnParticles(ball.x, ball.y, ball.color, 18, 150); // entry burst
          sim.spawnRing(ball.x, ball.y, ball.color);
          const rs = document.getElementById("radiusSlider");
          if (rs && sim.balls.size === 1) {
            rs.value = String(ball.radius);
            document.getElementById("radiusOutput").textContent = `${ball.radius}px`;
          }
          const chip = document.getElementById("workspace-status");
          if (chip) chip.textContent = "Ball received through the portal — now simulating here.";
        }
        if (result.action === "activated" || result.action === "already-activated") {
          reply("BALL_HANDOFF_ACCEPTED", {
            transferId: payload.transferId, ballId: payload.ballId,
            targetWindowId: entry.senderId, activated: true,
          });
        }
        break;
      }

      case "BALL_HANDOFF_TIMEOUT": {
        if (sim.stagedBalls.has(payload.transferId)) {
          portal.discardStagedTransfer(payload.transferId);
          sim.stagedBalls.delete(payload.transferId);
        }
        const pending = portal.pendingTransfers.get(payload.transferId);
        if (pending && pending.stage === "awaiting-ack") {
          portal.cancelTransfer(pending.transferId);
          sim.rollbackBall(sim.balls.get(pending.ballId), pending.direction);
          sim.lastCollision = "peer reported timeout → rolled back";
        }
        break;
      }
      default: break;
    }
  }

  /** Re-evaluate neighbours, peer recovery, staged expiry, HUD fields. */
  function refreshPortalHud() {
    if (!simHandle || !commStarted) return;
    const comm = PortalTab.communication;
    const wm = PortalTab.windowManager;
    const portal = PortalTab.portal;
    const sim = simHandle.sim;
    const peers = comm.getPeers();
    const peerIds = new Set(peers.map((p) => p.id));
    const myBounds = wm.getWindowBounds(PortalTab.windowId);
    const info = portal.evaluate(myBounds, peers);
    sim.portalInfo = info;
    sim.myBounds = myBounds;

    // Recovery: pending transfers whose target vanished → rollback balls.
    for (const t of [...portal.pendingTransfers.values()]) {
      if (!peerIds.has(t.targetId)) {
        portal.cancelTransfer(t.transferId);
        sim.rollbackBall(sim.balls.get(t.ballId), t.direction);
        sim.lastCollision = "portal peer disconnected → ball recovered";
      }
    }

    // Staged balls whose COMMITTED never arrived expire (Part 15/18).
    const now = Date.now();
    for (const [tid, staged] of [...sim.stagedBalls.entries()]) {
      if (now - staged.at > portal.config.stagedTtlMs) {
        portal.discardStagedTransfer(tid);
        sim.stagedBalls.delete(tid);
        comm.send("BALL_HANDOFF_TIMEOUT", {
          transferId: tid, sourceWindowId: PortalTab.windowId,
          targetWindowId: staged.from, reason: "staged-expired-no-commit",
        });
      }
    }

    const setIndicator = (id, sideInfo) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.toggle("is-active", !!sideInfo);
      el.classList.toggle("is-searching", !sideInfo && info.state === "searching");
    };
    setIndicator("portalLeft", info.left);
    setIndicator("portalRight", info.right);

    const badgeText = document.getElementById("connectionBadgeText");
    const badgeDot = document.querySelector("#connectionBadge .status-dot");
    let badge = "NO PEERS", conn = "No peers discovered", dotClass = "status-dot is-off";
    const adjacency = [["RIGHT", info.right], ["LEFT", info.left], ["BOTTOM", info.bottom], ["TOP", info.top]]
      .find(([, v]) => v);
    if (adjacency) {
      badge = `CONNECTED · ${adjacency[0]}`;
      conn = `Adjacent portal ${adjacency[0]} → ${shortId(adjacency[1].peer.id)}`;
      dotClass = "status-dot is-on";
    } else if (peers.length) {
      badge = "SEARCHING";
      conn = "Peers found — none adjacent yet";
      dotClass = "status-dot is-pending";
    }
    if (badgeText) badgeText.textContent = badge;
    if (badgeDot) badgeDot.className = dotClass;

    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set("infoConnection", conn);
    set("infoPeerCount", String(peers.length));
    set("infoPeerId", peers.length ? peers.map((p) => shortId(p.id)).join(", ") : "—");
    const nearest = peers[0];
    set("infoHeartbeatAge", nearest ? `${Math.max(0, Date.now() - nearest.lastSeen)} ms ago` : "—");
    set("infoMyBounds", `x:${myBounds.x} y:${myBounds.y} ${myBounds.width}×${myBounds.height}`);
    const pb = adjacency ? adjacency[1].peer.bounds : nearest && nearest.bounds;
    set("infoPeerBounds", pb ? `x:${pb.x} y:${pb.y} ${pb.width}×${pb.height}` : "—");
  }

  /* ---------------- boot ---------------- */

  function boot() {
    if (window.PortalTab.__booted) return;
    window.PortalTab.__booted = true;

    const statusEl = document.getElementById("workspace-status");
    const missing = findMissingModules();
    if (missing.length > 0) {
      statusEl.textContent =
        `Warning: module(s) failed to load: ${missing.join(", ")}. ` +
        "Check that js/ files are served next to index.html.";
      console.error("[PortalTab] Missing modules:", missing);
      return;
    }

    initialiseUI();
    try {
      simHandle = startSimulation(document.getElementById("stage"), document.getElementById("sim-canvas"));
    } catch (err) {
      statusEl.textContent = `Canvas failed to start: ${err.message}`;
      console.error("[PortalTab]", err);
      return;
    }

    bindControls();
    syncPauseUi();

    commStarted = PortalTab.communication.init(PortalTab.windowId, {
      onMessage: (entry) => { logMessage(entry); routeHandoffMessage(entry); },
      onPeersChanged: refreshPortalHud,
    });
    if (!commStarted) {
      statusEl.textContent =
        "BroadcastChannel unavailable — cross-window features disabled. " +
        "Use a recent Chrome/Edge/Firefox/Safari served over http://localhost.";
    } else {
      portalTimer = setInterval(refreshPortalHud, 250);
      refreshPortalHud();
      let resizeDebounce = null;
      window.addEventListener("resize", () => {
        clearTimeout(resizeDebounce);
        resizeDebounce = setTimeout(() => PortalTab.communication.broadcastBounds(), 150);
      });
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
          PortalTab.communication.send("HEARTBEAT", {
            bounds: PortalTab.windowManager.getWindowBounds(PortalTab.windowId),
          });
          PortalTab.communication.broadcastBounds();
          refreshPortalHud();
        }
      });
      window.addEventListener("beforeunload", () => {
        if (commStarted) PortalTab.communication.shutdown();
      });
    }

    document.getElementById("projectStatus").lastChild.textContent = "STEADY · PHYSICS LIVE";
    statusEl.textContent =
      "Drag any ball to flick it · B = add ball · Space = pause · R = reset · L = launch · D = debug.";
    console.info("[PortalTab] Parts 17–18 ready. Window ID:", PortalTab.windowId);

    window.addEventListener("pagehide", () => {
      if (portalTimer) clearInterval(portalTimer);
      if (PortalTab.portal) PortalTab.portal.shutdownTimers();
      if (commStarted) PortalTab.communication.shutdown();
      if (simHandle) simHandle.cleanup();
    }, { once: true });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
