// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import type { OverlayState } from "./puckMotion";

/**
 * When the creature gets out of the way.
 *
 * It follows the cursor, so while the cursor is still it is a shape sitting on
 * top of somebody's work saying nothing. Resting after a few seconds of
 * stillness costs nothing -- the cursor moving is exactly the signal that it is
 * wanted again, and that signal is already streaming in.
 *
 * Nothing here changes how the creature looks. It fades and comes back; the
 * drawing is untouched.
 */
export const blobIdlePolicy = Object.freeze({
  /**
   * How long the cursor has to be still.
   *
   * Short enough to actually get out of the way while reading, long enough that
   * an ordinary pause between two movements does not make it blink.
   */
  restAfterMs: 4_000,
  /** Long enough to read as leaving rather than being switched off. */
  fadeOutMs: 600,
  /**
   * Coming back is nearly immediate. Waking slowly reads as lag in the app
   * rather than as an animation.
   */
  fadeInMs: 140,
});

export type BlobPresenceInput = {
  overlayState: OverlayState;
  /** How long since the cursor last moved. */
  stillForMs: number;
  /** Something is being pointed at. */
  hasAcceptedGuidance: boolean;
  /** The one-off journey to the notch, which must never be interrupted. */
  isArriving: boolean;
  /**
   * A hand is driving the creature instead of the cursor.
   *
   * The cursor can be perfectly still for a minute while somebody points with
   * their hand, and resting then would hide the thing they are aiming.
   */
  isGesturePointing: boolean;
};

/**
 * Whether the creature has anything to say right now.
 *
 * Anything other than idle is Toki doing something -- listening, thinking,
 * pointing, asking, paused, failed -- and all of it is worth seeing. Only the
 * state that means "nothing is happening" is allowed to rest.
 */
function hasSomethingToShow(input: BlobPresenceInput): boolean {
  return (
    input.overlayState !== "idle" ||
    input.hasAcceptedGuidance ||
    input.isArriving ||
    input.isGesturePointing
  );
}

export function isBlobResting(input: BlobPresenceInput): boolean {
  if (hasSomethingToShow(input)) {
    return false;
  }

  return input.stillForMs >= blobIdlePolicy.restAfterMs;
}
