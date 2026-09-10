import assert from "node:assert/strict";
import test from "node:test";

import {
  blobIdlePolicy,
  isBlobResting,
} from "../apps/desktop/src/blobIdleVisibility.ts";

/**
 * When the creature is allowed to get out of the way.
 *
 * It follows the cursor, so a still cursor means it is sitting on somebody's
 * work saying nothing. The rule that matters is the other one: it may only rest
 * when there is genuinely nothing happening. A creature that vanished while it
 * was pointing at something would be worse than one that never rested.
 */

const resting = (over = {}) =>
  isBlobResting({
    overlayState: "idle",
    stillForMs: blobIdlePolicy.restAfterMs,
    hasAcceptedGuidance: false,
    isArriving: false,
    isGesturePointing: false,
    ...over,
  });

test("a still cursor and nothing happening lets it rest", () => {
  assert.equal(resting(), true);
});

test("it comes back the moment the cursor moves", () => {
  assert.equal(resting({ stillForMs: 0 }), false);
  assert.equal(resting({ stillForMs: blobIdlePolicy.restAfterMs - 1 }), false);
});

test("it never rests while it is pointing at something", () => {
  assert.equal(resting({ hasAcceptedGuidance: true, stillForMs: 60_000 }), false);
});

test("it never rests while Toki is doing anything", () => {
  for (const overlayState of [
    "listening",
    "thinking",
    "guiding",
    "confirmation_required",
    "paused",
    "error",
  ]) {
    assert.equal(
      resting({ overlayState, stillForMs: 60_000 }),
      false,
      `${overlayState} keeps the creature on screen`,
    );
  }
});

test("a hand pointing keeps it awake, however still the cursor is", () => {
  // The cursor can sit untouched for a minute while somebody aims with their
  // hand. Resting then would hide the thing being aimed.
  assert.equal(resting({ isGesturePointing: true, stillForMs: 60_000 }), false);
});

test("the arrival is never interrupted", () => {
  assert.equal(resting({ isArriving: true, stillForMs: 60_000 }), false);
});

test("coming back is faster than leaving", () => {
  // Leaving is an animation; arriving late reads as the app lagging.
  assert.ok(blobIdlePolicy.fadeInMs < blobIdlePolicy.fadeOutMs);
});
