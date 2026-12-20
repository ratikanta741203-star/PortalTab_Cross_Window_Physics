/**
 * window-manager.js — Where is this window on the desktop? (Part 11)
 *
 * Two coordinate spaces matter in PortalTab:
 *   - CANVAS (local) coordinates: (0,0) is the canvas top-left, x grows
 *     right, y grows down. The ball's x/y live here.
 *   - DESKTOP (screen) coordinates: (0,0) is the screen's top-left corner.
 *     A window's viewport occupies a rectangle here, obtained from
 *     screenX/screenY (window position) and innerWidth/innerHeight (size).
 *
 * A ball at canvas (100, 50) in a window whose viewport starts at desktop
 * (400, 200) is at desktop (500, 250). Converting through desktop space is
 * what lets two different windows agree on "the same place" (Part 14).
 *
 * Browsers fire no reliable "window moved" event, so geometry is POLLED
 * (the 500 ms heartbeat in communication.js carries fresh bounds).
 *
 * Chrome-offset caveat: screenY refers to the top of the whole browser
 * window (including toolbar/tab strip), while innerHeight is only the
 * web-page area. (outerHeight - innerHeight) approximates that strip, so
 * the viewport's desktop top ≈ screenY + chromeOffsetY. This is an
 * approximation (scrollbars, devtools, OS decorations vary), which is why
 * Part 12 allows a small edge-gap tolerance when matching neighbours.
 */
"use strict";

window.PortalTab = window.PortalTab || {};

PortalTab.windowManager = {
  /**
   * Current viewport rectangle in desktop coordinates.
   * @param {string} windowId this window's unique ID (included for messages)
   * @returns {{id:string,x:number,y:number,width:number,height:number,timestamp:number}}
   */
  getWindowBounds(windowId) {
    const chromeOffsetY = window.outerHeight - window.innerHeight;
    return {
      id: windowId,
      x: window.screenX,
      y: window.screenY + chromeOffsetY,
      width: window.innerWidth,
      height: window.innerHeight,
      timestamp: Date.now(),
    };
  },

  /**
   * Validate an untrusted bounds object (e.g. received over the channel).
   * @returns {boolean} true only for finite numbers with positive size
   */
  isValidBounds(b) {
    return !!b && typeof b === "object"
      && Number.isFinite(b.x) && Number.isFinite(b.y)
      && Number.isFinite(b.width) && Number.isFinite(b.height)
      && b.width > 0 && b.height > 0;
  },

  /** Canvas/local point → desktop point: screen = bounds.origin + local. */
  localToScreen(point, bounds) {
    return { x: point.x + bounds.x, y: point.y + bounds.y };
  },

  /** Desktop point → canvas/local point: local = screen - bounds.origin. */
  screenToLocal(point, bounds) {
    return { x: point.x - bounds.x, y: point.y - bounds.y };
  },

  /** Right/bottom desktop edges of a bounds rectangle (convenience). */
  right(bounds) { return bounds.x + bounds.width; },
  bottom(bounds) { return bounds.y + bounds.height; },

  /**
   * Vertical overlap range shared by two rectangles, in desktop Y.
   * @returns {{top:number,bottom:number,height:number}} height 0 = no overlap
   */
  verticalOverlap(a, b) {
    const top = Math.max(a.y, b.y);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    return { top, bottom, height: Math.max(0, bottom - top) };
  },

  /** Horizontal overlap range shared by two rectangles, in desktop X. */
  horizontalOverlap(a, b) {
    const left = Math.max(a.x, b.x);
    const right = Math.min(a.x + a.width, b.x + b.width);
    return { left, right, width: Math.max(0, right - left) };
  },
};
