// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import type { ScreenCandidate } from "@toki/shared";

/**
 * Keeping Toki out of its own evidence.
 *
 * The screenshot is of the whole display, so Toki's own panel is in it, and the
 * text recogniser reads the panel's own words back out as candidates. That is
 * not a small amount of noise: the panel renders the command it was given, so
 * the resulting candidate matches the request perfectly *by being the request*.
 *
 * Measured on one real answer. The winner was OCR text reading "Open the
 * profile menu." at y=119 -- Toki's own echo of what was asked -- scoring 124.6
 * on exact-label, four goal words, a recognised action, a recognised object and
 * a matched action-object pair. The highest score anywhere in this codebase,
 * and it beat every real control on screen. Two more of Toki's own controls
 * were in the same list: its instruction from the previous answer, and its own
 * "Upgrade to Pro" pill.
 *
 * It is a feedback loop, and it gets *worse* the clearer the command is,
 * because a clearer command makes a better match against itself.
 */

export type ScreenRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * How much of a candidate has to lie inside Toki's own window to be its own.
 *
 * Not "touches at all". A real control partly under the panel is still a real
 * control, and dropping it would make Toki blind to the top of every window it
 * happens to overlap. Mostly-inside is the honest reading of "this is ours".
 */
export const ownWindowOverlapThreshold = 0.6;

function overlapArea(candidate: ScreenCandidate, region: ScreenRegion): number {
  const width =
    Math.min(candidate.x + candidate.width, region.x + region.width) -
    Math.max(candidate.x, region.x);
  const height =
    Math.min(candidate.y + candidate.height, region.y + region.height) -
    Math.max(candidate.y, region.y);

  return width <= 0 || height <= 0 ? 0 : width * height;
}

export function isOwnWindowCandidate(
  candidate: ScreenCandidate,
  regions: readonly ScreenRegion[],
): boolean {
  const area = candidate.width * candidate.height;

  if (area <= 0) {
    return false;
  }

  return regions.some(
    (region) => overlapArea(candidate, region) / area >= ownWindowOverlapThreshold,
  );
}

/**
 * Drop everything that is Toki looking at itself.
 *
 * Applied before ranking rather than after, so its own echo never competes for
 * one of the twenty places that go to the model.
 */
export function withoutOwnWindows(
  candidates: readonly ScreenCandidate[],
  regions: readonly ScreenRegion[],
): ScreenCandidate[] {
  if (regions.length === 0) {
    return [...candidates];
  }

  return candidates.filter(
    (candidate) => !isOwnWindowCandidate(candidate, regions),
  );
}
