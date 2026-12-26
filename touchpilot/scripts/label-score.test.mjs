import assert from "node:assert/strict";
import test from "node:test";

import {
  clampScore,
  describeScore,
  dialSweepDegrees,
  labelScoreMax,
  labelScoreMin,
  scoreFromPointer,
  scoreToAngle,
  stepScore,
  usefulAtOrAbove,
  verdictForScore,
} from "../apps/desktop/src/labelScore.ts";
import { bandFor } from "./label-report.mjs";

/**
 * The dial that replaced two buttons.
 *
 * Its one job is turning a drag into a number somebody meant. The failure that
 * matters is not being a few percent out -- it is recording the opposite of
 * what was intended, which a circle makes possible in a way a row of buttons
 * never did.
 */

test("the ends of the dial are reachable and distinct", () => {
  assert.equal(scoreToAngle(labelScoreMin), -90);
  assert.equal(scoreToAngle(labelScoreMax), 90);
  assert.notEqual(
    scoreToAngle(labelScoreMin),
    scoreToAngle(labelScoreMax),
    "a full circle would put nought and a hundred on the same spot",
  );
});

test("the middle of the dial points straight up", () => {
  assert.equal(scoreToAngle(50), 0);
});

test("the sweep leaves the whole bottom half dead", () => {
  assert.ok(dialSweepDegrees < 360);
  assert.equal(dialSweepDegrees, 180, "a gauge, not a knob");
  assert.equal(360 - dialSweepDegrees, 180, "90 degrees of dead zone each side");
});

test("pointing straight up is the midpoint", () => {
  assert.equal(scoreFromPointer(0, -100), 50);
});

/**
 * The ends are the horizontals, which is the reason for a half circle.
 *
 * Straight left and straight right are the two directions a hand finds without
 * looking, so putting nought and a hundred there makes the extremes the
 * easiest points to hit rather than the hardest.
 */
test("the ends sit on the horizontals", () => {
  assert.equal(scoreFromPointer(-100, 0), labelScoreMin);
  assert.equal(scoreFromPointer(100, 0), labelScoreMax);
});

test("the quarters sit on the diagonals", () => {
  assert.equal(scoreFromPointer(-70, -70), 25);
  assert.equal(scoreFromPointer(70, -70), 75);
});

test("an angle survives a round trip back to a score", () => {
  for (const score of [0, 10, 25, 50, 75, 90, 100]) {
    const angle = (scoreToAngle(score) * Math.PI) / 180;
    const back = scoreFromPointer(Math.sin(angle) * 80, -Math.cos(angle) * 80);
    assert.ok(
      Math.abs(back - score) <= 1,
      `${score} came back as ${back}`,
    );
  }
});

/**
 * The one that matters.
 *
 * Dragging off the bottom of a circle is a slip, and a naive mapping answers it
 * by wrapping -- so a hand that slid below "no use at all" would record
 * "exactly right". The nearer end has to win.
 */
test("slipping below the dial snaps to the nearer end, never across", () => {
  assert.equal(scoreFromPointer(-20, 100), labelScoreMin, "below and left is still low");
  assert.equal(scoreFromPointer(20, 100), labelScoreMax, "below and right is still high");
  assert.equal(scoreFromPointer(-1, 100), labelScoreMin);
  assert.equal(scoreFromPointer(1, 100), labelScoreMax);
});

test("the centre is not a direction, so it holds the midpoint", () => {
  assert.equal(scoreFromPointer(0, 0), usefulAtOrAbove);
});

test("scores are clamped, rounded, and survive nonsense", () => {
  assert.equal(clampScore(-40), 0);
  assert.equal(clampScore(140), 100);
  assert.equal(clampScore(49.6), 50);
  assert.equal(clampScore(Number.NaN), usefulAtOrAbove);
  assert.equal(clampScore(Number.POSITIVE_INFINITY), usefulAtOrAbove);
});

test("the verdict is derived at the midpoint, not stored separately", () => {
  assert.equal(verdictForScore(0), "wrong");
  assert.equal(verdictForScore(49), "wrong");
  assert.equal(verdictForScore(50), "useful");
  assert.equal(verdictForScore(100), "useful");
});

test("every score has words, and the ends are not a band", () => {
  assert.equal(describeScore(0), "no use at all");
  assert.equal(describeScore(100), "exactly right");
  assert.notEqual(describeScore(99), describeScore(100));
  assert.notEqual(describeScore(0), describeScore(1));

  for (let score = 0; score <= 100; score += 1) {
    assert.ok(describeScore(score).length > 0, `${score} had no words`);
  }
});

test("the arrow keys cross the dial and stop at the ends", () => {
  assert.equal(stepScore(50, 1), 55);
  assert.equal(stepScore(50, -1), 45);
  assert.equal(stepScore(100, 1), 100);
  assert.equal(stepScore(0, -1), 0);
});

/**
 * The dial and the report must agree about what a number means.
 *
 * The report duplicates these bands rather than importing them, because it
 * reads a file and cannot load a module full of import.meta.env. Duplication
 * is only safe while something checks it, so this is that something: every
 * score from nought to a hundred, both sides, same word.
 */
test("the report's bands and the dial's words never drift apart", () => {
  for (let score = 0; score <= 100; score += 1) {
    assert.equal(
      bandFor(score),
      describeScore(score),
      `the two disagree at ${score}`,
    );
  }
});
