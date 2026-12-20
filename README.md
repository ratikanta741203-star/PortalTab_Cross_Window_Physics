# PortalTab — Cross-Window Physics Sandbox

**One Ball. Two Windows. One Shared World.**

PortalTab is a vanilla-JavaScript physics sandbox spanning two (or more)
separate browser windows. A ball rolls in one window, reaches the shared
edge, and continues in the neighbouring window at the same height and
velocity — located through desktop-space coordinates, discovered through
`BroadcastChannel`, and moved under a reliable ownership-transfer protocol.
No server, no framework, no physics engine, no build step.

## Features

- **Physics** — delta-time engine (px/s, frame-rate independent), wall
  bouncing with configurable restitution, click-and-flick launching
  (mouse + touch) with a velocity-preview arrow and min/max launch speeds.
- **Cross-window communication** — `BroadcastChannel("portaltab-sync")` with
  strict envelope validation, automatic peer discovery, 500 ms heartbeats.
- **Window geometry** — live desktop bounds (`screenX/screenY`,
  `innerWidth/Height`, chrome-offset correction), polled because browsers
  expose no window-move event; `localToScreen()` / `screenToLocal()` helpers.
- **Portal neighbours** — horizontal (and vertical) detection with edge-gap
  tolerance, vertical-overlap requirements, nearest-peer selection and
  ambiguity rejection. Glowing connected / pulsing searching / grey solid
  portal edges.
- **Reliable handoff** — REQUEST → ACCEPTED → COMMITTED protocol with
  transfer IDs, a processed-transfer registry, retries, timeouts and safe
  rollback. The source freezes its ball before sending; the receiver
  activates only on COMMITTED, so a ball is never active in two windows.
- **Multiple balls** — up to 6 independently owned balls, each with its own
  ID, trail, and transfer lock; simultaneous transfers of different balls.
- **Effects** — glowing portal energy flow, motion trails, collision
  particles, portal entry/exit bursts and rings, handoff direction arrows,
  staged-ball ghosts (all render-only, toggleable).
- **Controls & debug** — launch/reset/add-ball/pause, speed, ball-size and
  flick-power sliders, trail/particles/coordinate/debug toggles, keyboard
  shortcuts (`Space`, `R`, `L`, `B`, `D`), FPS/frame-time readout, live
  debug dashboard and BroadcastChannel message log.

## Technology stack

HTML5 · CSS3 · Vanilla JavaScript (ES6+) · Canvas 2D · `BroadcastChannel` ·
`requestAnimationFrame` · Window geometry APIs · `crypto.randomUUID()`
No frameworks, libraries, physics engines, backend, or build step.

## Architecture — one responsibility per file

```
PortalTab/
├── index.html                  # UI shell: nav, workspace, info panel, controls
├── README.md
├── css/style.css               # design tokens + responsive glass UI
├── js/
│   ├── app.js                  # bootstrap, canvas loop, rendering, effects,
│   │                           #   input, controls, protocol routing, HUD
│   ├── physics.js              # ball numbers only: create/step/launch,
│   │                           #   delta-time motion, wall/portal edges
│   ├── communication.js        # BroadcastChannel, validation, discovery,
│   │                           #   heartbeat registry, cleanup
│   ├── window-manager.js       # desktop bounds + coordinate conversion
│   └── portal.js               # neighbour detection, crossing checks,
│                               #   coordinate mapping, ownership protocol core
└── assets/screenshots/         # drop captures here
```

Scripts are classic tags sharing a `window.PortalTab` namespace, loaded at
the end of `<body>` in dependency order. Physics never touches the DOM;
rendering never mutates physics; communication never touches either
directly — `app.js` orchestrates.

## Running locally (VS Code Live Server)

1. Open the `PortalTab` folder in VS Code → **Open with Live Server**
   (or run `python -m http.server 5173 --directory PortalTab`).
2. Open `http://localhost:5173` in Chrome/Edge/Firefox/Safari.
   Live Server/localhost matters: `BroadcastChannel` needs a secure context
   and pairs windows **on the same origin**; `file://` will not pair windows.

## Opening two windows & testing the handoff

1. Open the URL twice (two browser windows, not tabs — separate windows have
   separate screen positions). Drag them side by side so their edges nearly
   touch; alignment within a few dozen px and substantial vertical overlap
   counts as adjacent.
2. Both badges should read `CONNECTED · RIGHT/LEFT`; the touching edges glow.
   Press `D` to see HELLO/HEARTBEAT traffic in the message log.
3. **Launch** the ball toward the seam (button, `L`, or drag-release flick
   opposing the direction you want). It freezes at the edge, shows a
   `HANDOFF →` indicator, then appears in the other window continuing at the
   same desktop height and velocity. Roll it back the other way to test the
   reverse transfer.
4. Offset one window's height on purpose: the ball still lands at the same
   screen height (see Q01). Separate the windows: edges go grey/pulsing and
   the ball bounces like a wall again. Close one window mid-flight: the
   survivor detects the dead peer in ~2–3 s and portals revert to walls.
5. Press `B` (max 6) for extra balls and watch independent transfers.

## Mandatory technical questions

### Q01 — What exact values cross the channel, and where is Y adjusted when Window B is lower?

**`BALL_HANDOFF_REQUEST`** is sent by `PortalTab.portal.sendBallHandoff()`
(`js/portal.js`). The envelope (built in `communication.js:send()`) is
`{ type, senderId, timestamp, payload }`, with payload:

```js
{
  transferId:    transfer.transferId,      // crypto.randomUUID() from beginTransfer()
  ballId:        ball.id,                  // the ball's own crypto.randomUUID()
  sourceWindowId, targetWindowId,          // window crypto.randomUUID()s
  ballState: { x, y,                        // SOURCE-LOCAL (canvas) position
               vx, vy,                      // px/s — direction + speed preserved
               radius, color },
  sourceBounds:  { id, x, y, width, height, timestamp },  // sender's desktop rect
  targetBoundsAtSend,                      // sender's last-known receiver rect
  timestamp
}
```

The follow-ups are `{ transferId, ballId, sourceWindowId, targetWindowId }`
for `BALL_HANDOFF_ACCEPTED` (plus `activated: true` on the activation
confirmation), `BALL_HANDOFF_COMMITTED`, and `BALL_HANDOFF_TIMEOUT`
(plus `reason`).

**The Y adjustment** happens receiver-side in
`PortalTab.portal.mapBallCoordinates(ballState, sourceBounds, targetBounds)`,
called by `receiveBallHandoff()` with the receiver's *fresh* bounds:

```js
const screen = wm.localToScreen({ x: ballState.x, y: ballState.y }, sourceBounds);
// screenY = sourceBounds.y + ball.y
const local = wm.screenToLocal(screen, targetBounds);
// targetY = screenY - targetBounds.y
```

If Window B is lower, `targetBounds.y` is larger, so `targetY` shrinks by
exactly that difference and the ball keeps its desktop height. Verified
example: A at `y=100`, ball local `y=200` → screen `300`; B at `y=160` →
local `y=140`. The result is then clamped inside B's viewport by radius.

### Q02 — The exact portal-edge frame, and duplicate prevention

1. **Edge test (same frame as motion):** in `app.js:updatePhysics()`, before
   stepping a ball, `edges.openRight` is set only if `sim.portalInfo.right`
   exists **and** `portal.isBallInPortalOverlap()` confirms the ball's
   desktop Y (`myBounds.y + ball.y`) lies inside the shared overlap.
2. **Integration + detection:** `physics.step()` applies
   `ball.x += ball.vx * dt`; its right-edge branch (`ball.x > width - radius`)
   sees the open edge, clamps `ball.x = width - radius`, does **not** reflect
   velocity, and returns `"portal-right"` (a closed edge instead reflects
   `vx` × restitution — solid wall).
3. **Re-validation + freeze:** `app.js` finds `portalHit`, then
   `portal.checkPortalCrossing(side, ball, sim.myBounds, sim.portalInfo)`
   re-checks peer, overlap, and the per-ball lock. `portal.beginTransfer()`
   sets `ball.active = false` and stores the record in
   `portal.pendingTransfers` keyed by a fresh `transferId`.
4. **Why no second message fires:** `physics.step()` returns immediately for
   inactive balls, so the crossing cannot re-trigger; `beginTransfer()`
   returns `null` whenever `pendingForBall(ball.id)` exists, so even a
   repeated call cannot create a second transfer for that ball.
5. **Request/ack/commit:** `sendBallHandoff()` posts
   `BALL_HANDOFF_REQUEST` and arms a 1.2 s timer. The receiver runs
   `receiveBallHandoff()`: `validateReceivedBall()` → processed-registry
   lookup → ownership check → stages the ball **inactive** (mapped via
   `mapBallCoordinates`) → replies `BALL_HANDOFF_ACCEPTED`. The source's
   `markAccepted()` (sender + transferId + stage checked) posts
   `BALL_HANDOFF_COMMITTED`; the receiver's `commitReceivedBall()` flips the
   staged ball active **once** and confirms (`ACCEPTED, activated:true`),
   upon which the source deletes its frozen copy.
6. **Duplicates:** every retry reuses the same `transferId` and stored
   payload. A repeated REQUEST hits `processedTransfers` and replays the
   cached decision (`resend-accepted` / `resend-activated`) without staging
   a second ball; a repeated COMMITTED returns `already-activated`.
7. **Timeouts:** no ACCEPTED within 3 attempts → `BALL_HANDOFF_TIMEOUT` +
   source rollback (the receiver never activated, since activation requires
   COMMITTED). ACCEPTED but no activation-confirm → COMMITTED is resent;
   after final timeout the source copy stays frozen/inactive — deliberately
   *not* rolled back, because the receiver may already own the ball.
   Reset is the manual recovery. A receiver-side 4 s staged TTL discards
   never-committed copies.

## Testing performed

Automated (Node, executing the shipped modules): syntax of all 5 JS files;
delta-time frame-rate independence (60 Hz vs 144 Hz identical landing);
four-wall bounce with radius + restitution; neighbour classification
(RIGHT with Y-offset, separated and tiny-overlap rejection, LEFT, BOTTOM);
coordinate mapping both directions incl. lower-B alignment; protocol
validation, duplicate REQUEST/COMMITTED idempotency, already-owns rejection;
simultaneous two-ball pendings with per-ball lock; receiver-timeout rollback
hook; stale-peer sweep and GOODBYE removal; resize clamping; 20k physics
steps in ~15 ms; channel/timer cleanup; HTTP 200 serving of all assets —
**all passed**. A headless browser was not available in the build
environment, so in-browser two-window visuals/interactions (flick gestures,
edge glow, screenshots) are left to the manual checklist above — no manual
test is claimed as passed here.

## Known limitations

- `BroadcastChannel`: same origin, same browser/profile only; `file://`
  never pairs. Fire-and-forget delivery (mitigated by heartbeats/retries).
- No universal window-move event: geometry polls every 500 ms; the
  browser-chrome offset (`outerHeight − innerHeight`) is approximate —
  hence the 28 px edge tolerance.
- Windows must be horizontally/vertically adjacent (within tolerance) with
  ≥80 px / ≥25% overlap; floating a window far away intentionally disables
  its portal.
- If a COMMITTED activation-confirm is somehow lost after retries, the
  source ball stays frozen until Reset (chosen over risking duplicates).
- Background tabs throttle timers; peer timeout is 2.5 s to tolerate that,
  so a closed window's portal may glow for up to ~2–3 s afterwards.
- Screenshots: none captured yet — `assets/screenshots/` is ready for them.

## Future improvements

- Screenshots/short screen recording of a two-window handoff.
- Optional gravity/friction/restitution sliders (config exists in
  `physics.js`), sound effects (button-gated, muted by default option).
- Vertical-portal defaults tuning for stacked displays.
- Ball trails preserved across handoff (currently per-window).

## Deployment (GitHub Pages / Netlify)

Deploy this folder as a static site (publish directory = `PortalTab/`, or
repo root containing `index.html`). **Both windows must open the same
deployed origin** — same scheme/host/port — for `BroadcastChannel` to pair
them; two different deployments (or localhost vs production) will never see
each other. No build step or environment variables are required.

## Roadmap status

Parts 01–20 complete: foundation/UI/canvas · delta-time physics, walls,
click-and-flick, controls/debug · BroadcastChannel, discovery, geometry,
neighbours · crossing, transfer, ownership protocol, heartbeat recovery ·
effects, multi-ball + vertical portals, testing/docs, final delivery.
