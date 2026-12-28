import assert from "node:assert/strict";
import test from "node:test";

import {
  correctionIsAnswerable,
  filterLabelChoices,
  labelChoicesFor,
} from "../apps/desktop/src/labelChoices.ts";
import { usefulAtOrAbove } from "../apps/desktop/src/labelScore.ts";
import {
  buildGuidanceLabel,
  canJudge,
} from "../apps/desktop/src/guidanceLabels.ts";

/**
 * The list somebody picks the right control out of, in the notch panel.
 *
 * What this has to get right is not the rendering -- it is that a choice is
 * never hidden and never duplicated. A control missing from the list pushes
 * somebody towards "it was in neither list", and that answer means something
 * specific and damaging: that the probe never found the control at all. A row
 * claiming that about a control the probe did find is a false negative in the
 * one measurement the whole labelling pass exists to produce.
 */

function candidate(id, label, role = "AXButton") {
  return { id, label, role, x: 0, y: 0, width: 10, height: 10 };
}

function snapshot({ sent = [], pool = [] } = {}) {
  return {
    guidanceRequest: { goal: "open settings", screen: { candidates: sent } },
    guidanceCandidatePool: pool,
  };
}

test("the sent candidates come first, in the order the model saw them", () => {
  const choices = labelChoicesFor(
    snapshot({
      sent: [candidate("ax-1", "Save"), candidate("ax-2", "Cancel")],
      pool: [candidate("ax-9", "Print")],
    }),
  );

  assert.deepEqual(
    choices.map((choice) => choice.id),
    ["ax-1", "ax-2", "ax-9"],
  );
  assert.deepEqual(
    choices.map((choice) => choice.sent),
    [true, true, false],
  );
});

/**
 * The pool contains the sent ones too, because it is everything collected.
 *
 * Listed once, as sent. Twice would put one control in both groups, and the
 * sent flag is the thing that separates "the model chose badly" from "the
 * budget threw the answer away" -- a control in both groups answers neither.
 */
test("a control that was sent is not listed again as cut", () => {
  const sent = candidate("ax-1", "Save");
  const choices = labelChoicesFor(
    snapshot({ sent: [sent], pool: [sent, candidate("ax-9", "Print")] }),
  );

  assert.equal(choices.length, 2);
  assert.equal(choices.filter((choice) => choice.id === "ax-1").length, 1);
  assert.equal(choices[0].sent, true);
});

/**
 * Nothing is capped.
 *
 * The accessibility walk collects over two hundred controls on a rich page. A
 * cap would be comfortable to render and would silently remove the right
 * answer from somebody's reach, so the list stays whole and the panel scrolls.
 */
test("a pool of hundreds reaches the panel entire", () => {
  const pool = Array.from({ length: 237 }, (_, index) =>
    candidate(`ax-${index}`, `Control ${index}`),
  );
  const choices = labelChoicesFor(snapshot({ sent: pool.slice(0, 20), pool }));

  assert.equal(choices.length, 237);
  assert.equal(choices.filter((choice) => choice.sent).length, 20);
});

test("no request means nothing to point at, rather than a crash", () => {
  assert.deepEqual(labelChoicesFor({ guidanceRequest: null }), []);
  assert.deepEqual(
    labelChoicesFor({ guidanceRequest: null, guidanceCandidatePool: [] }),
    [],
  );
});

test("a request with no candidates still lists the collected ones", () => {
  const choices = labelChoicesFor({
    guidanceRequest: { goal: "open settings", screen: {} },
    guidanceCandidatePool: [candidate("ocr-3", "Preferences")],
  });

  assert.deepEqual(choices, [
    { id: "ocr-3", label: "Preferences", role: "AXButton", sent: false },
  ]);
});

test("typing part of a name narrows the list, ignoring case", () => {
  const choices = labelChoicesFor(
    snapshot({
      sent: [candidate("ax-1", "Save Draft"), candidate("ax-2", "Cancel")],
    }),
  );

  assert.deepEqual(
    filterLabelChoices(choices, "sav").map((choice) => choice.id),
    ["ax-1"],
  );
  assert.deepEqual(
    filterLabelChoices(choices, "SAVE").map((choice) => choice.id),
    ["ax-1"],
  );
});

/**
 * The role is searchable as well as the label.
 *
 * Two controls called "Open" where one is a button and one is a menu item is
 * ordinary, and the role is then the only thing that tells them apart.
 */
test("the role matches too", () => {
  const choices = labelChoicesFor(
    snapshot({
      sent: [
        candidate("ax-1", "Open", "AXButton"),
        candidate("ax-2", "Open", "AXMenuItem"),
      ],
    }),
  );

  assert.deepEqual(
    filterLabelChoices(choices, "menuitem").map((choice) => choice.id),
    ["ax-2"],
  );
});

test("an empty query hides nothing", () => {
  const choices = labelChoicesFor(
    snapshot({ sent: [candidate("ax-1", "Save")] }),
  );

  assert.equal(filterLabelChoices(choices, "").length, 1);
  assert.equal(filterLabelChoices(choices, "   ").length, 1);
});

/**
 * The question only exists below the midpoint.
 *
 * Above it the row says Toki was broadly right, so a correction naming a
 * different control contradicts the row it sits in. Dragging the dial back up
 * has to take the question away, which is what ties this to the score rather
 * than to a switch of its own.
 */
test("naming the right control is only answerable while the dial says wrong", () => {
  assert.equal(correctionIsAnswerable(0), true);
  assert.equal(correctionIsAnswerable(usefulAtOrAbove - 1), true);
  assert.equal(correctionIsAnswerable(usefulAtOrAbove), false);
  assert.equal(correctionIsAnswerable(100), false);
});

/**
 * A nudge inside "wrong" keeps the pick; crossing the midpoint drops it.
 *
 * Stated as its own test because it is the behaviour somebody will actually
 * meet: pick a control at forty, then adjust to forty-five because the first
 * number felt harsh. Losing the pick there would be maddening, and keeping it
 * across the midpoint would be dishonest.
 */
test("adjusting within wrong keeps the question open", () => {
  assert.equal(correctionIsAnswerable(40), true);
  assert.equal(correctionIsAnswerable(45), true);
  assert.equal(correctionIsAnswerable(49), true);
  assert.equal(correctionIsAnswerable(51), false);
});

/**
 * The question the panel and the builder must answer identically.
 *
 * The overlay holds an answer because `canJudge` said so, and the panel offers
 * its dial because the same held answer exists. If this ever drifted from what
 * `buildGuidanceLabel` accepts, the panel would invite judgements the builder
 * silently discards -- which is indistinguishable, from the outside, from the
 * bug this whole surface was built to fix.
 */
test("an answer is judgeable exactly when a row can be built from it", () => {
  const answered = {
    guidanceProviderMode: "live",
    guidanceFixture: "safe",
    guidanceRequest: { goal: "open settings", traceId: "t1", screen: {} },
    guidanceResult: { step: { target: { label: "Settings", x: 1, y: 2, width: 3, height: 4 } } },
    guidanceProviderError: null,
    guidanceProviderName: "gemini",
    captureMetadata: null,
  };

  assert.equal(canJudge(answered), true);
  assert.notEqual(
    buildGuidanceLabel({
      snapshot: answered,
      score: 10,
      recordedAt: "2026-12-28T00:00:00.000Z",
      enabled: true,
    }),
    null,
  );

  // A refusal with a stated reason is a row, and one of the better ones.
  const refused = { ...answered, guidanceResult: null, guidanceProviderError: "nothing found" };
  assert.equal(canJudge(refused), true);

  // Silence is not.
  assert.equal(canJudge({ ...answered, guidanceResult: null, guidanceProviderError: null }), false);
  // Mock guidance proves plumbing, not a screen.
  assert.equal(canJudge({ ...answered, guidanceProviderMode: "mock" }), false);
  assert.equal(canJudge({ ...answered, guidanceFixture: "risky" }), false);
  assert.equal(canJudge({ ...answered, guidanceRequest: null }), false);
  assert.equal(
    canJudge({ ...answered, guidanceRequest: { ...answered.guidanceRequest, goal: "   " } }),
    false,
  );
});
