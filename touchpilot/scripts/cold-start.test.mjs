import assert from "node:assert/strict";
import test from "node:test";

import {
  coldStartNotice,
  coldStartPolicy,
  planColdStartWaits,
} from "../apps/desktop/src/coldStart.ts";

/**
 * How long Toki waits for a service that fell asleep.
 *
 * The free tier suspends after fifteen minutes and answers 502 or 503 the
 * instant it is asked while nothing is listening. Its own dashboard warns of
 * "50 seconds or more" to wake; measured on this project, a good wake took
 * 12.4 seconds.
 *
 * The app used to wait four seconds and try once. That covers neither number,
 * so the retry written to survive a cold start failed on exactly the request it
 * existed for -- and a person was told guidance was unavailable while their own
 * service was starting up for them.
 */

const total = (waits) => waits.reduce((sum, wait) => sum + wait, 0);

test("the waiting outlasts a real cold start", () => {
  // The number that matters: the host's own warning is 50 seconds, and four
  // was never going to reach it.
  assert.ok(
    total(planColdStartWaits()) >= 50_000,
    `${total(planColdStartWaits()) / 1000}s of patience is short of the 50s the host warns about`,
  );
});

test("waiting stops rather than becoming a hang", () => {
  // A service that is genuinely broken has to be reported as broken. Two
  // minutes of overlay is not a diagnosis.
  assert.ok(total(planColdStartWaits()) <= coldStartPolicy.totalBudgetMs);
  assert.ok(coldStartPolicy.totalBudgetMs <= 90_000);
});

test("the first look is quick, and no single wait looks like a hang", () => {
  const waits = planColdStartWaits();

  // A host merely mid-restart answers in seconds and should not be charged
  // the full patience.
  assert.equal(waits[0], coldStartPolicy.firstWaitMs);
  assert.ok(waits[0] <= 5_000);

  for (const wait of waits) {
    assert.ok(wait <= coldStartPolicy.maximumWaitMs, `${wait}ms between attempts`);
  }
});

test("there are several attempts, not one", () => {
  // Several medium waits catch the service the moment it is ready. One long
  // wait sleeps through its own recovery.
  const waits = planColdStartWaits();

  assert.ok(waits.length >= 4, `${waits.length} attempts`);
  // Each wait is at least as long as the one before: quick first, patient later.
  for (let index = 1; index < waits.length; index += 1) {
    assert.ok(waits[index] >= waits[index - 1]);
  }
});

test("a nonsense policy waits rather than looping", () => {
  assert.deepEqual(planColdStartWaits({ ...coldStartPolicy, firstWaitMs: 0 }), []);
  assert.deepEqual(planColdStartWaits({ ...coldStartPolicy, totalBudgetMs: 0 }), []);
});

test("the notice says what is happening and roughly how long", () => {
  // "Guidance unavailable" for a service that is starting normally reads as
  // broken, and that is the one explanation that makes somebody quit and try
  // again -- cancelling the wake they were most of the way through.
  assert.match(coldStartNotice, /wak/iu);
  assert.match(coldStartNotice, /minute/iu);
  assert.ok(coldStartNotice.length < 80, "it has to fit the notch");
});
