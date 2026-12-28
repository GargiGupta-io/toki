// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * Telling Toki's own windows apart from the screen it is guiding.
 *
 * Toki watches every click on the display, and a click that lands on the
 * control it is pointing at means "done, find me the next step". That is the
 * whole point of the feature, and it does not know where the click came from
 * -- the monitor reports a position and nothing else.
 *
 * So reaching for Toki's own panel counts as working. Pressing the dial to
 * say an answer was wrong could advance the very answer being judged, and
 * once it advanced there was nothing left to judge: the panel reported that
 * Toki was finding the next step, and the judgement somebody had come to make
 * no longer had a subject.
 *
 * A click on a window Toki is drawing cannot be progress on the task, because
 * the task is in a different application. The overlay is the exception and
 * deliberately not listed by callers: it covers the whole display, so
 * excluding it would exclude everything.
 */

export type ScreenFrame = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ClickPoint = { x: number; y: number };

/**
 * Whether a click landed on one of Toki's own windows.
 *
 * No padding, unlike the target hit test. That one is generous because a
 * person aiming at a small control deserves the benefit of the doubt; this
 * one answers "whose window is this", where there is no doubt to give and a
 * margin would start swallowing clicks on whatever sits next to the panel.
 */
export function clickLandedOnOwnWindow(
  click: ClickPoint,
  frames: readonly ScreenFrame[],
): boolean {
  return frames.some(
    (frame) =>
      // A window with no area is one that is hidden or not yet laid out.
      // Treating it as a region would swallow a click at its corner.
      frame.width > 0 &&
      frame.height > 0 &&
      click.x >= frame.x &&
      click.x <= frame.x + frame.width &&
      click.y >= frame.y &&
      click.y <= frame.y + frame.height,
  );
}

/**
 * A window's frame in the same coordinates a click arrives in.
 *
 * Clicks come from the display's own event stream, in points from the top
 * left of the main display. Window positions and sizes come from the window
 * system in device pixels, so they are divided by the scale factor -- on a
 * Retina display, skipping that puts the panel at twice its real distance
 * from the corner and every comparison is wrong by a factor of two.
 */
export function frameFromWindow(
  position: { x: number; y: number },
  size: { width: number; height: number },
  scaleFactor: number,
): ScreenFrame {
  const scale = scaleFactor > 0 ? scaleFactor : 1;

  return {
    x: position.x / scale,
    y: position.y / scale,
    width: size.width / scale,
    height: size.height / scale,
  };
}
