import assert from "node:assert/strict";
import test from "node:test";

import {
  evidenceSource,
  latestPerAnswer,
  readHistoryRows,
  render,
  summarise,
} from "./guidance-history-report.mjs";

/**
 * The report that reads the overlay's own history.
 *
 * Two things have to hold. The arithmetic has to survive a state log that
 * repeats one answer hundreds of times, because the whole point is counting
 * answers rather than rows. And the output has to stay clean enough to paste
 * somewhere public, because the ids it reads are built out of whatever was on
 * the user's screen.
 */

const row = (over = {}) => ({
  recordedAt: "2026-09-01T10:00:00.000Z",
  sequence: 1,
  state: {
    guidance: {
      traceId: "t1",
      targetId: "ax-settings",
      targetLabel: "Settings",
      providerName: "local-candidate-ranking",
      providerError: null,
      providerMode: "real",
      safetyAction: "allow",
      sessionStatus: "waiting_for_user",
      issueCount: 0,
      ...(over.guidance ?? {}),
    },
  },
  ...(over.row ?? {}),
});

const answersFrom = (rows) => latestPerAnswer(rows);

test("one answer repeated across the log counts once", () => {
  const rows = Array.from({ length: 200 }, (_, i) =>
    row({ row: { sequence: i } }),
  );

  assert.equal(
    answersFrom(rows).length,
    1,
    "two hundred state rows describe a single answer",
  );
});

test("the last state of an answer is the one kept", () => {
  const answers = answersFrom([
    row({ guidance: { sessionStatus: "waiting_for_user" } }),
    row({ guidance: { sessionStatus: "blocked" } }),
  ]);

  assert.equal(answers.length, 1);
  assert.equal(answers[0].sessionStatus, "blocked");
});

test("rows with no guidance and no trace are skipped rather than counted", () => {
  const rows = [
    row(),
    { recordedAt: "2026-09-01T10:00:00.000Z", state: {} },
    { recordedAt: "2026-09-01T10:00:00.000Z", state: { guidance: null } },
    row({ guidance: { traceId: "" } }),
  ];

  assert.equal(answersFrom(rows).length, 1);
});

test("unparseable lines are dropped without taking the file down", () => {
  const text = [JSON.stringify(row()), "{ not json", "", JSON.stringify(row())].join(
    "\n",
  );

  assert.equal(readHistoryRows(text).length, 2);
});

test("evidence is named by where it came from", () => {
  assert.equal(evidenceSource("ax-settings"), "accessibility");
  assert.equal(evidenceSource("ocr-candidate-37"), "screen text");
  assert.equal(evidenceSource("dom-button-4"), "browser dom");
  assert.equal(evidenceSource("vision-model-target"), "model's own box");
  assert.equal(evidenceSource("something-else"), "other");
});

test("no target is a refusal, not an unknown source", () => {
  assert.equal(evidenceSource(null), "none");
  assert.equal(evidenceSource(""), "none");
  assert.equal(evidenceSource(undefined), "none");
});

test("refusals and answers are counted apart", () => {
  const summary = summarise(
    answersFrom([
      row({ guidance: { traceId: "a", targetId: "ax-one" } }),
      row({ guidance: { traceId: "b", targetId: null } }),
      row({ guidance: { traceId: "c", targetId: null } }),
    ]),
  );

  assert.equal(summary.answers, 3);
  assert.equal(summary.pointed, 1);
  assert.equal(summary.refused, 2);
});

test("the evidence split is taken over answers that pointed, not all answers", () => {
  const summary = summarise(
    answersFrom([
      row({ guidance: { traceId: "a", targetId: "ocr-one" } }),
      row({ guidance: { traceId: "b", targetId: "ax-two" } }),
      row({ guidance: { traceId: "c", targetId: null } }),
    ]),
  );

  const rendered = render(summary);

  assert.match(rendered, /screen text\s+1\s+50%/);
  assert.match(rendered, /accessibility\s+1\s+50%/);
});

test("providers are kept apart rather than pooled", () => {
  const summary = summarise(
    answersFrom([
      row({ guidance: { traceId: "a", providerName: "gemini", targetId: "ax-one" } }),
      row({ guidance: { traceId: "b", providerName: "gemini", targetId: null } }),
      row({
        guidance: {
          traceId: "c",
          providerName: "claude-cli-dev",
          targetId: null,
          providerError: "transport",
        },
      }),
    ]),
  );

  const byProvider = new Map(summary.byProvider);

  assert.deepEqual(byProvider.get("gemini"), { answers: 2, pointed: 1, errors: 0 });
  assert.deepEqual(byProvider.get("claude-cli-dev"), {
    answers: 1,
    pointed: 0,
    errors: 1,
  });
  assert.match(render(summary), /read the\nrows separately/);
});

/**
 * The one that matters most.
 *
 * A target id is the control's own label in a filename-safe disguise, so a real
 * log holds things like somebody's inbox address. This report exists to be
 * pasted into terminals and issues, so the id must never reach the output --
 * only the category derived from it.
 */
test("nothing from the screen reaches the output", () => {
  const rendered = render(
    summarise(
      answersFrom([
        row({
          guidance: {
            traceId: "a",
            targetId: "ax-search-results-someone-example-com-gmail",
            targetLabel: "Search results for someone@example.com - Gmail",
          },
        }),
      ]),
    ),
  );

  assert.doesNotMatch(rendered, /someone/, "no address fragment");
  assert.doesNotMatch(rendered, /example/, "no domain fragment");
  assert.doesNotMatch(rendered, /Search results/, "no control label");
  assert.match(rendered, /accessibility/, "the category still gets reported");
});

test("an empty log asks for a command rather than printing zeroes", () => {
  assert.match(render(summarise([])), /No answers in the history file/);
});

test("a log where nothing was ever pointed at says so and stops", () => {
  const rendered = render(
    summarise(answersFrom([row({ guidance: { traceId: "a", targetId: null } })])),
  );

  assert.match(rendered, /Nothing was ever pointed at/);
  assert.doesNotMatch(rendered, /which evidence won/);
});

test("the report says out loud that it cannot replace the labels", () => {
  const rendered = render(
    summarise(answersFrom([row({ guidance: { traceId: "a", targetId: "ax-one" } })])),
  );

  assert.match(rendered, /label-report\.mjs is still the one that decides/);
});
