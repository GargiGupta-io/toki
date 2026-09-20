import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyWrong,
  latestPerAnswer,
  readLabels,
  render,
  summarise,
} from "./label-report.mjs";

/**
 * The report that decides where the next month goes.
 *
 * Its whole job is one three-way split: when Toki was wrong, was the right
 * control sent and passed over, collected and cut by the budget, or never
 * found at all. Three answers, three projects that share nothing, and the
 * arithmetic has to be right because nobody will re-derive it by hand.
 */

const row = (over = {}) => ({
  version: 1,
  traceId: "t1",
  verdict: "wrong",
  goal: "Answer the question",
  context: { app: "Firefox", window: "Quiz" },
  candidates: [{ id: "ax-sent-1", label: "Sent" }],
  pool: [{ id: "ax-cut-1", label: "Cut" }],
  poolTotal: 2,
  chosen: { candidateId: "ax-sent-1", label: "Sent" },
  shouldHaveChosen: null,
  note: null,
  ...over,
});

test("the three failures are told apart by where the right control was", () => {
  assert.equal(
    classifyWrong(row({ shouldHaveChosen: { kind: "candidate", candidateId: "ax-sent-1" } })),
    "sent_not_chosen",
    "the model had it and picked something else",
  );
  assert.equal(
    classifyWrong(row({ shouldHaveChosen: { kind: "candidate", candidateId: "ax-cut-1" } })),
    "cut_by_budget",
    "the walk found it and the slice of twenty dropped it",
  );
  assert.equal(
    classifyWrong(row({ shouldHaveChosen: { kind: "not-offered" } })),
    "never_collected",
    "no model fixes this one",
  );
  assert.equal(classifyWrong(row()), "unmarked", "judged wrong, never corrected");
});

test("an answer counts once, however many times it was judged", () => {
  /*
   * A verdict and a correction arrive as two rows for the same trace, and
   * changing your mind writes a third. Counting rows would weight the answers
   * that were revised most heavily -- exactly the ones somebody was least
   * sure about.
   */
  const answers = latestPerAnswer([
    row({ verdict: "wrong", shouldHaveChosen: null }),
    row({ verdict: "wrong", shouldHaveChosen: { kind: "not-offered" } }),
  ]);

  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0].shouldHaveChosen, { kind: "not-offered" });
});

test("a row with no trace stands on its own", () => {
  // Nothing to match it against, so collapsing it would silently delete it.
  const answers = latestPerAnswer([
    row({ traceId: null }),
    row({ traceId: null }),
    row({ traceId: "t9" }),
  ]);

  assert.equal(answers.length, 3);
});

test("the split is counted out of the corrected rows, not all of them", () => {
  // An unmarked wrong is a real judgement that votes on nothing. Folding it
  // into the denominator would shrink every share and read as progress.
  const summary = summarise([
    row({ traceId: "a", shouldHaveChosen: { kind: "candidate", candidateId: "ax-cut-1" } }),
    row({ traceId: "b", shouldHaveChosen: { kind: "not-offered" } }),
    row({ traceId: "c" }),
    row({ traceId: "d", verdict: "useful", shouldHaveChosen: null }),
  ]);

  assert.equal(summary.answers, 4);
  assert.equal(summary.wrong, 3);
  assert.equal(summary.decided, 2);
  assert.equal(summary.split.unmarked, 1);
  assert.equal(summary.split.cut_by_budget, 1);
  assert.equal(summary.split.never_collected, 1);
});

test("a thin sample says so instead of looking decisive", () => {
  // A split from four rows will read as 50/50 and mean nothing, and this is
  // the number a month of work gets spent on.
  const thin = render(
    summarise([row({ traceId: "a", shouldHaveChosen: { kind: "not-offered" } })]),
  );

  assert.match(thin, /this split is noise/u);
});

test("no judgements says what to do rather than printing zeroes", () => {
  const empty = render(summarise([]));

  assert.match(empty, /No judgements yet/u);
  assert.doesNotMatch(empty, /0%/u);
});

test("a corrupt line does not take the report down with it", () => {
  // The file is appended to by a running app. A half-written final line is a
  // normal thing to find, not a reason to refuse to report on the rest.
  const rows = readLabels(
    [JSON.stringify(row()), "{ broken", "", JSON.stringify(row({ traceId: "t2" }))].join("\n"),
  );

  assert.equal(rows.length, 2);
});
