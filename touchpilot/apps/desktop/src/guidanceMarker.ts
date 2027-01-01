// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * The rectangle the dotted marker draws.
 *
 * Separate from the component that renders it so it can be tested without a
 * browser, and because every bug it exists to fix was a geometry bug rather
 * than a drawing one.
 *
 * A labelling pass produced three rows where the model named the right control
 * and the row still scored badly, all of them complaints about this rectangle:
 * "the dotted box is too small", "doesn't fit the words properly", "telling
 * the correct control but pointing at the wrong thing".
 */

export type MarkerRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** Breathing room, so the outline does not sit on the control's own edge. */
export const MARKER_PADDING_PX = 8;

/*
 * The smallest a marker is allowed to be.
 *
 * The rectangle comes from whatever reported the control, and what gets
 * reported is often tighter than the thing a person sees: an icon's glyph
 * without its button, a label's text box without the row it sits in. Padding
 * around a rectangle that was already too small still reads as too small, and
 * the complaint it produces is not "wrong control" but "it is pointing at the
 * wrong thing" -- the marker lands inside the control and looks like it is
 * singling out a letter.
 *
 * Roughly a small toolbar button. It never shrinks anything.
 */
export const MARKER_MINIMUM_WIDTH_PX = 48;
export const MARKER_MINIMUM_HEIGHT_PX = 28;

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), Math.max(low, high));
}

/**
 * Three jobs, in order: never be smaller than a marker somebody can see, add
 * breathing room, and stay on the display. The last one matters because a
 * marker pushed off the screen is invisible exactly when it is needed -- a
 * control in the top-left corner would otherwise lose its padding to a
 * negative coordinate.
 */
export function markerRect(
  target: MarkerRect,
  viewport: { width: number; height: number },
): MarkerRect {
  // Grown from the centre, so a marker that had to be widened still sits on
  // the thing it names rather than beside it.
  const width =
    Math.max(target.width, MARKER_MINIMUM_WIDTH_PX) + MARKER_PADDING_PX * 2;
  const height =
    Math.max(target.height, MARKER_MINIMUM_HEIGHT_PX) + MARKER_PADDING_PX * 2;
  const centreX = target.x + target.width / 2;
  const centreY = target.y + target.height / 2;

  const bounded = {
    width: Math.min(width, viewport.width),
    height: Math.min(height, viewport.height),
  };

  return {
    x: clamp(centreX - bounded.width / 2, 0, viewport.width - bounded.width),
    y: clamp(centreY - bounded.height / 2, 0, viewport.height - bounded.height),
    width: bounded.width,
    height: bounded.height,
  };
}
