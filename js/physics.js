/**
 * physics.js — Ball object, delta-time movement, wall collisions, launching.
 *
 * Ownership: numbers only. No DOM, no Canvas, no communication.
 * app.js calls step(ball, deltaTime, width, height) once per frame and
 * renders whatever state results. That separation is what lets the same
 * physics later run identically in a receiving window (Part 14).
 *
 * Units (Part 05): positions in CSS pixels, velocities in px/second,
 * deltaTime in seconds. Movement is therefore refresh-rate independent:
 * a 60 Hz and a 144 Hz display move the ball the same distance per second.
 *
 * Parts in this file:
 *   04 createBall          05 delta-time step()
 *   06 wall collisions + restitution (all four walls are SOLID here;
 *      left/right become portals only in Part 13)
 *   07 launch() with min/max speed clamping (used by click-and-flick)
 */
"use strict";

window.PortalTab = window.PortalTab || {};

PortalTab.physics = {
  /** Physics settings. Mutable at runtime (Part 08 controls write here). */
  config: {
    gravity: 0,            // px/s^2 (0 = weightless; gravity controls are a later enhancement)
    restitution: 1,        // wall bounce energy retention: 1 = perfect bounce, 0.8 = loses 20%
    maxSpeed: 1200,        // px/s hard safety cap on ball speed
    minLaunchSpeed: 120,   // px/s minimum flick/button launch speed
    maxLaunchSpeed: 900,   // px/s maximum flick/button launch speed
  },

  /**
   * Create a ball centred in a workspace of the given size.
   * @param {number} width  workspace width in CSS px
   * @param {number} height workspace height in CSS px
   * @returns ball object {id,x,y,radius,vx,vy,color,active} (vx/vy in px/s)
   */
  createBall(width, height) {
    return {
      id: crypto.randomUUID(),
      x: width / 2,
      y: height / 2,
      radius: 14,
      vx: 150,             // px/s → right
      vy: 100,             // px/s → down
      color: "#39FF88",
      active: true,
    };
  },

  /** Current speed magnitude in px/s. */
  speedOf(ball) {
    return Math.hypot(ball.vx, ball.vy);
  },

  /**
   * Clamp a ball's speed into [min, max] preserving direction.
   * A stationary ball keeps its (zero) direction untouched.
   */
  clampSpeed(ball, min, max) {
    const speed = Math.hypot(ball.vx, ball.vy);
    if (speed === 0 || (speed >= min && speed <= max)) return;
    const target = Math.min(Math.max(speed, min), max);
    const scale = target / speed;
    ball.vx *= scale;
    ball.vy *= scale;
  },

  /**
   * Set the ball's velocity from a launch vector (Part 07).
   * The resulting speed is clamped to [minLaunchSpeed, maxLaunchSpeed].
   * @param {object} ball ball to launch
   * @param {number} vx desired horizontal velocity px/s
   * @param {number} vy desired vertical velocity px/s
   * @returns {boolean} false if the vector was (near-)zero, else true
   */
  launch(ball, vx, vy) {
    if (!ball || Math.hypot(vx, vy) < 1) return false;
    ball.vx = vx;
    ball.vy = vy;
    this.clampSpeed(ball, this.config.minLaunchSpeed, this.config.maxLaunchSpeed);
    ball.active = true;
    return true;
  },

  /**
   * Advance the ball by deltaTime seconds and resolve wall collisions.
   * Movement model (Part 05):  ball.x += ball.vx * deltaTime  (same for y).
   *
   * Collision handling (Part 06, deliberately non-recursive):
   *   1. integrate position once,
   *   2. clamp the position back inside (accounting for radius),
   *   3. reflect the velocity component, scaled by restitution.
   * Each axis is handled exactly once, so no iteration/recursion is needed
   * and the ball can never end up outside or stuck oscillating in a wall.
   *
   * @param {object} ball
   * @param {number} deltaTime seconds (already clamped by the caller)
   * @param {number} width  workspace width in CSS px
   * @param {number} height workspace height in CSS px
   * @param {{openLeft?:boolean, openRight?:boolean, openTop?:boolean, openBottom?:boolean}} [edges]
   *   Part 13: a side is "open" only when a valid portal exists there AND
   *   the ball is inside the shared overlap (app.js checks via portal.js).
   *   An open side reports "portal-left"/"portal-right" and clamps the ball
   *   at the edge WITHOUT reflecting — app.js then freezes it via
   *   portal.beginTransfer(). A closed side is a solid wall (Part 06).
   * @returns {string[]} walls/portals hit, e.g. ["right"] or ["portal-right"]
   */
  step(ball, deltaTime, width, height, edges = {}) {
    const collisions = [];
    if (!ball || !ball.active || !(deltaTime > 0)) return collisions;

    // 1) Integrate (Part 05 movement model).
    ball.x += ball.vx * deltaTime;
    ball.y += ball.vy * deltaTime;

    const r = ball.radius;
    const rest = this.config.restitution;

    // 2+3) Left / right edges: portal if open (Part 13), else solid wall.
    if (ball.x < r) {
      if (edges.openLeft) {
        ball.x = r;
        collisions.push("portal-left");
      } else {
        ball.x = r;
        ball.vx = Math.abs(ball.vx) * rest;
        collisions.push("left");
      }
    } else if (ball.x > width - r) {
      if (edges.openRight) {
        ball.x = width - r;
        collisions.push("portal-right");
      } else {
        ball.x = width - r;
        ball.vx = -Math.abs(ball.vx) * rest;
        collisions.push("right");
      }
    }

    // Top / bottom edges: portal if open (Part 18 vertical), else wall.
    if (ball.y < r) {
      if (edges.openTop) {
        ball.y = r;
        collisions.push("portal-top");
      } else {
        ball.y = r;
        ball.vy = Math.abs(ball.vy) * rest;
        collisions.push("top");
      }
    } else if (ball.y > height - r) {
      if (edges.openBottom) {
        ball.y = height - r;
        collisions.push("portal-bottom");
      } else {
        ball.y = height - r;
        ball.vy = -Math.abs(ball.vy) * rest;
        collisions.push("bottom");
      }
    }

    this.clampSpeed(ball, 0, this.config.maxSpeed);
    return collisions;
  },

  /**
   * Pull a ball back inside after a resize/radius change, keeping its
   * velocity direction. Used by app.js (Part 03 sizing, Part 08 radius).
   */
  clampInside(ball, width, height) {
    if (!ball) return;
    ball.x = Math.min(Math.max(ball.x, ball.radius), Math.max(ball.radius, width - ball.radius));
    ball.y = Math.min(Math.max(ball.y, ball.radius), Math.max(ball.radius, height - ball.radius));
  },
};
