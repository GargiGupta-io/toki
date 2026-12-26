// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * How right an answer was, on a dial rather than as a yes or a no.
 *
 * Two words could not carry what judging an answer actually feels like. Toki
 * pointing at the right control while saying the wrong thing about it is not
 * "wrong", and pointing one row above the right control is not "useful"; both
 * came back as the same press, and the difference between them is exactly the
 * difference between a prompt problem and a ranking problem.
 *
 * A dial rather than a slider because the panel is a notch: a bar long enough
 * to aim at costs more width than the whole surface has, and a short one is a
 * worse control than the two buttons it replaced. A circle with a line in it
 * reads as an amount at a glance, takes the width of its own height, and can
 * be dragged, scrolled or typed at.
 *
 * **The raw number is stored, and the yes-or-no is derived from it.** Storing
 * only "useful" would throw away the thing that was just gained, and the
 * threshold is a guess that will want moving once there are enough rows to
 * look at. Keeping the score means moving it later is a re-read of the file
 * rather than a re-labelling of everything.
 */

export const labelScoreMin = 0;
export const labelScoreMax = 100;

/**
 * The midpoint, which is where "wrong" stops and "useful" starts.
 *
 * Arbitrary, and deliberately recorded as arbitrary. Nothing has been measured
 * that says fifty is the right cut; it is the middle of the dial, which is the
 * only defensible place to put it before the data exists.
 */
export const usefulAtOrAbove = 50;

/**
 * Degrees of travel, and where the travel starts.
 *
 * Half a circle, so the dial is a gauge: nought at the left, a hundred at the
 * right, and the midpoint straight up. The whole bottom half is dead space,
 * which is the point -- a full circle has no end, so the lowest and highest
 * values would sit on the same spot and a small drag past either one would
 * jump to the other.
 *
 * Half rather than three quarters because the ends then land on the
 * horizontals, which are the two directions a hand can find without looking.
 * The cost is resolution: the same drag now covers more score per degree, so
 * the dial is coarser to aim. For a judgement made in bands that is the right
 * trade, and the arrow keys are there when a number matters.
 */
export const dialSweepDegrees = 180;
const dialStartDegrees = -90;

export function clampScore(value: number): number {
  if (!Number.isFinite(value)) {
    return usefulAtOrAbove;
  }

  return Math.min(labelScoreMax, Math.max(labelScoreMin, Math.round(value)));
}

/** Where the line points, in degrees clockwise from twelve o'clock. */
export function scoreToAngle(score: number): number {
  const clamped = clampScore(score);

  return (
    dialStartDegrees +
    ((clamped - labelScoreMin) / (labelScoreMax - labelScoreMin)) *
      dialSweepDegrees
  );
}

/**
 * A pointer position relative to the dial's centre, as a score.
 *
 * `dx` and `dy` are in screen coordinates, so `dy` grows downwards. Distance
 * from the centre is ignored on purpose: once a drag has started, letting the
 * cursor leave the circle and keep steering is what makes a control this small
 * usable at all.
 */
export function scoreFromPointer(dx: number, dy: number): number {
  if (dx === 0 && dy === 0) {
    return usefulAtOrAbove;
  }

  // atan2(x, -y) measures clockwise from straight up, which is how the dial is
  // drawn. The more familiar atan2(y, x) measures anticlockwise from the right.
  const degrees = (Math.atan2(dx, -dy) * 180) / Math.PI;
  const fromStart = degrees - dialStartDegrees;

  // Below the gap there is no honest answer, so the nearer end wins. Without
  // this, dragging off the bottom of the dial silently wraps to the opposite
  // extreme -- the one place a slip would record the opposite of what was meant.
  if (fromStart < 0) {
    return fromStart < -(360 - dialSweepDegrees) / 2 ? labelScoreMax : labelScoreMin;
  }

  if (fromStart > dialSweepDegrees) {
    return fromStart > dialSweepDegrees + (360 - dialSweepDegrees) / 2
      ? labelScoreMin
      : labelScoreMax;
  }

  return clampScore((fromStart / dialSweepDegrees) * labelScoreMax);
}

export type ScoreVerdict = "useful" | "wrong";

export function verdictForScore(score: number): ScoreVerdict {
  return clampScore(score) >= usefulAtOrAbove ? "useful" : "wrong";
}

/**
 * The score in words, so the number is not the only thing to go on.
 *
 * Five bands rather than a percentage read aloud, because nobody means
 * seventy-three. The bands are what somebody is actually choosing between; the
 * number underneath is what survives for the report to re-cut later.
 */
export function describeScore(score: number): string {
  const clamped = clampScore(score);

  if (clamped === labelScoreMin) return "no use at all";
  if (clamped < 25) return "mostly wrong";
  if (clamped < usefulAtOrAbove) return "wrong, but close";
  if (clamped < 75) return "partly right";
  if (clamped < labelScoreMax) return "nearly right";

  return "exactly right";
}

/** One step of the arrow keys. Coarse enough to cross the dial quickly. */
export const scoreKeyboardStep = 5;

export function stepScore(score: number, direction: -1 | 1): number {
  return clampScore(clampScore(score) + direction * scoreKeyboardStep);
}
