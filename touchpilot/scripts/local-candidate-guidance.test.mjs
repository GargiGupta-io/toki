import assert from "node:assert/strict";
import test from "node:test";

import {
  createLocalCandidateGuidance,
  GUIDANCE_MIN_CONFIDENCE,
} from "../apps/desktop/src/localCandidateGuidance.ts";

/**
 * When the free guess is allowed to end the request.
 *
 * This pass runs before any screenshot leaves the machine, so whatever it
 * returns is the answer -- the model is only asked about what it declines. That
 * makes it the most consequential step in the pipeline and the least capable:
 * it is a keyword ranker that cannot read the screen.
 *
 * Measured failure, on a browser showing a quiz: asked to "Answer the question
 * on the screen", it returned a Webex chat bubble in the bottom-right corner.
 * A real button, the right size, from the most trusted evidence source, and
 * nothing to do with the request. It scored 31.8, which is 0.55 confidence
 * against a floor of 0.7 -- so it was refused a moment later, having already
 * spent the request that the model would have answered.
 */

const candidate = (over = {}) => ({
  id: "ax-example-1",
  label: "Example",
  role: "AXButton",
  source: "accessibility",
  x: 100,
  y: 100,
  width: 40,
  height: 24,
  rank: { score: 60, relevance: 30, position: 1, reasons: [] },
  ...over,
});

const requestFor = (goal, candidates) => ({
  traceId: "trace-1",
  goal,
  screen: { candidates },
});

test("a target that shares nothing with the request is left to the model", () => {
  const response = createLocalCandidateGuidance(
    requestFor("Answer the question on the screen.", [
      candidate({ id: "ax-webex-52", label: "Webex", rank: { score: 31.8, relevance: 0, position: 1, reasons: [] } }),
    ]),
  );

  assert.equal(response.mode, "unavailable");
  assert.match(response.error, /shares nothing with the request/u);
});

test("a target too weak to survive the safety floor is left to the model", () => {
  // 45/70 is 0.64: enough to be picked, never enough to be shown. Taking the
  // request with it is worse than not guessing at all.
  const response = createLocalCandidateGuidance(
    requestFor("Open settings", [
      candidate({ label: "Settings", rank: { score: 45, relevance: 20, position: 1, reasons: [] } }),
    ]),
  );

  assert.equal(response.mode, "unavailable");
  assert.match(response.error, /against a floor of 0\.7/u);
});

test("a strong, corresponding target is answered without asking the model", () => {
  const response = createLocalCandidateGuidance(
    requestFor("Click submit", [
      candidate({ id: "ax-submit-3", label: "Submit", rank: { score: 64, relevance: 40, position: 1, reasons: [] } }),
    ]),
  );

  assert.equal(response.mode, "real");
  assert.equal(response.result.step.target.candidateId, "ax-submit-3");
  assert.ok(response.result.step.confidence >= GUIDANCE_MIN_CONFIDENCE);
});

test("the best candidate wins, not whichever came first", () => {
  /*
   * The list arrives in coverage order -- what matched the request, then a
   * spread across the window so twenty candidates are not all one toolbar. So
   * "first" meant "furthest from everything already chosen", which is how a
   * corner widget came to be the answer.
   */
  const response = createLocalCandidateGuidance(
    requestFor("Submit the form", [
      candidate({ id: "ax-corner-9", label: "Submit feedback", rank: { score: 52, relevance: 12, position: 1, reasons: [] } }),
      candidate({ id: "ax-submit-3", label: "Submit", rank: { score: 66, relevance: 40, position: 2, reasons: [] } }),
    ]),
  );

  assert.equal(response.mode, "real");
  assert.equal(response.result.step.target.candidateId, "ax-submit-3");
});

test("confidence is not invented for a candidate that earned none", () => {
  // There used to be a floor of 0.55 under this, so a score of five and a score
  // of forty both reported the same number to the safety policy.
  const response = createLocalCandidateGuidance(
    requestFor("Play music", [
      candidate({ label: "Play", rank: { score: 5, relevance: 12, position: 1, reasons: [] } }),
    ]),
  );

  assert.equal(response.mode, "unavailable");
  assert.match(response.error, /is 0\.07 against a floor/u);
});

test("nothing on screen is still said plainly", () => {
  const response = createLocalCandidateGuidance(requestFor("Click submit", []));

  assert.equal(response.mode, "unavailable");
  assert.equal(response.providerName, "local-candidate-ranking");
});
