// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import type { GuidanceSession, TargetBox } from "@toki/shared";

/**
 * How far Toki will follow one question before stopping to say so.
 *
 * A session continues by itself: the region around the target is watched, a
 * change means the step was done, and the same question is asked again against
 * the new screen. That is what makes "where do I sign out?" walk somebody
 * through a menu they had not opened -- and it is also a loop with nothing
 * stopping it.
 *
 * The loop is not hypothetical. Every answer that cannot find the thing may
 * return a route instead, a route is a target, a target is watched, and
 * clicking it changes the region. An application where the asked-for control
 * genuinely does not exist gives a chain of plausible next hops for as long as
 * somebody keeps following them.
 */
export const guidanceHopPolicy = Object.freeze({
  /**
   * Four, because the deepest real path is about three.
   *
   * Sign out is avatar then menu item. Changing a margin in a word processor
   * is menu, dialog, field. Three hops covers what applications actually
   * bury, and the fourth is the benefit of the doubt.
   */
  maxHops: 4,
  /**
   * How close two targets must be to count as the same place, in points.
   *
   * Being sent back to a control already visited is the other way a chain
   * fails to end, and it does not need four hops to be obviously wrong. A
   * target within a few points of an earlier one is the same control -- boxes
   * for the same thing move slightly between screenshots.
   */
  sameTargetWithinPx: 12,
});

export type HopVerdict =
  | { continue: true }
  | { continue: false; reason: "too_many_hops" | "went_back" };

function isSamePlace(a: TargetBox, b: TargetBox): boolean {
  const { sameTargetWithinPx } = guidanceHopPolicy;

  return (
    Math.abs(a.x - b.x) <= sameTargetWithinPx &&
    Math.abs(a.y - b.y) <= sameTargetWithinPx
  );
}

/**
 * Whether this session may take another step toward the same goal.
 *
 * Asked before continuing rather than after answering, so a chain that is
 * going nowhere costs nothing further -- no screenshot, no request, no money.
 */
export function canTakeAnotherHop(
  session: Pick<GuidanceSession, "previousTargets">,
  nextTarget?: TargetBox | null,
): HopVerdict {
  const visited = session.previousTargets;

  if (visited.length >= guidanceHopPolicy.maxHops) {
    return { continue: false, reason: "too_many_hops" };
  }

  if (
    nextTarget != null &&
    visited.some((record) => isSamePlace(record.target, nextTarget))
  ) {
    return { continue: false, reason: "went_back" };
  }

  return { continue: true };
}

/**
 * What to say when the chain stops, in the words somebody can act on.
 *
 * Both endings are Toki admitting it has run out of moves, and neither is the
 * person's fault -- so neither sentence blames them or asks them to try the
 * same thing again.
 */
export function describeHopLimit(
  reason: "too_many_hops" | "went_back",
  goal: string,
): string {
  const asked = goal.trim().length > 0 ? `"${goal.trim()}"` : "that";

  return reason === "went_back"
    ? `That leads back where we started. I can't find ${asked} from here.`
    : `I've opened a few things looking for ${asked} and not found it. It may not be in this app.`;
}
