import assert from "node:assert/strict";
import test from "node:test";

import {
  canTakeAnotherHop,
  describeHopLimit,
  guidanceHopPolicy,
} from "../apps/desktop/src/guidanceHopLimit.ts";

/**
 * A session that continues by itself has to be able to stop.
 *
 * The region around a target is watched, a change means the step was done, and
 * the same question is asked again against the new screen. That is what walks
 * somebody through a menu they had not opened. It is also a loop, and every
 * answer that cannot find the thing may return another route to follow.
 */

const visited = (...boxes) => ({
  previousTargets: boxes.map((target, index) => ({
    stepIndex: index,
    recordedAt: "2026-09-25T00:00:00.000Z",
    target,
  })),
});

const box = (x, y) => ({ x, y, width: 40, height: 24, label: `at ${x},${y}` });

test("an ordinary chain is allowed to continue", () => {
  assert.deepEqual(canTakeAnotherHop(visited(box(10, 10)), box(400, 300)), {
    continue: true,
  });
});

test("a chain stops after the deepest path applications actually use", () => {
  // Sign out is avatar then menu item; a margin is menu, dialog, field. Three
  // hops covers what is really buried and the fourth is the benefit of the
  // doubt.
  const deep = visited(...Array.from({ length: guidanceHopPolicy.maxHops }, (_, i) => box(i * 50, 0)));
  const verdict = canTakeAnotherHop(deep, box(900, 900));

  assert.equal(verdict.continue, false);
  assert.equal(verdict.reason, "too_many_hops");
});

test("being sent back where it has been is stopped immediately", () => {
  // The other way a chain fails to end, and it does not need four hops to be
  // obviously wrong.
  const verdict = canTakeAnotherHop(visited(box(100, 100), box(500, 400)), box(104, 96));

  assert.equal(verdict.continue, false);
  assert.equal(verdict.reason, "went_back");
});

test("a box that merely drifted between screenshots is the same place", () => {
  // The same control measures a few points differently from one capture to the
  // next; treating that as a new place would defeat the check entirely.
  assert.ok(guidanceHopPolicy.sameTargetWithinPx >= 8);
  assert.equal(
    canTakeAnotherHop(visited(box(300, 200)), box(308, 194)).continue,
    false,
  );
});

test("a fresh session can always take its first step", () => {
  assert.equal(canTakeAnotherHop({ previousTargets: [] }, box(10, 10)).continue, true);
});

test("stopping says what happened without blaming anyone", () => {
  const back = describeHopLimit("went_back", "Where do I sign out?");
  const deep = describeHopLimit("too_many_hops", "Where do I sign out?");

  assert.match(back, /leads back where we started/u);
  assert.match(deep, /may not be in this app/u);
  for (const message of [back, deep]) {
    assert.doesNotMatch(message, /try again|you /iu, "neither asks for a retry");
  }
});
