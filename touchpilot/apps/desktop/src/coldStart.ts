// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * Waiting out a service that fell asleep.
 *
 * The guidance service runs on a free tier that suspends after fifteen minutes
 * without a request. Waking it takes real time: the host answers 502 or 503
 * instantly while nothing is listening, and its own dashboard warns of "50
 * seconds or more". Measured on this project: 12.4 seconds on a good wake.
 *
 * The app used to wait four seconds and try once. That covers none of the range
 * above, so the retry that existed to survive a cold start almost always failed
 * on exactly the request it was written for, and the person was told guidance
 * was unavailable while their service was busy starting up for them.
 *
 * A scheduled ping was supposed to prevent all of this. Measured over sixty
 * runs it did not: GitHub throttles scheduled workflows, so a ping asked for
 * every ten minutes arrived every thirty-eight, and every single gap was longer
 * than the fifteen minutes that put the service to sleep. Waiting properly is
 * therefore the thing that has to work, not the fallback.
 *
 * Kept apart from the client because this is arithmetic and a promise about how
 * long somebody is asked to stand there, which is worth testing on its own.
 */

export const coldStartPolicy = Object.freeze({
  /**
   * The first wait, and the shortest.
   *
   * A host that is merely mid-restart answers within a few seconds, and that
   * case should not be charged the full patience below.
   */
  firstWaitMs: 4_000,

  /**
   * The longest single wait.
   *
   * Past this the app looks hung between attempts. Several medium waits also
   * give the service more chances to answer the moment it is ready, rather
   * than sleeping through its own recovery.
   */
  maximumWaitMs: 20_000,

  /**
   * The most time to spend waiting in total.
   *
   * Comfortably past the host's own "50 seconds or more", and short enough
   * that a service which is genuinely broken is reported as broken rather than
   * leaving somebody watching an overlay for two minutes.
   */
  totalBudgetMs: 75_000,
});

/**
 * How long to wait before each retry, in order.
 *
 * Doubling, capped, and stopped once the next wait would take the total past
 * the budget -- so the sequence never promises more patience than the policy
 * allows, and the caller can simply walk it.
 */
export function planColdStartWaits(policy = coldStartPolicy): number[] {
  const { firstWaitMs, maximumWaitMs, totalBudgetMs } = policy;

  if (firstWaitMs <= 0 || totalBudgetMs <= 0) {
    return [];
  }

  const waits: number[] = [];
  let wait: number = firstWaitMs;
  let spent = 0;

  while (spent + wait <= totalBudgetMs) {
    waits.push(wait);
    spent += wait;
    wait = Math.min(wait * 2, maximumWaitMs);
  }

  return waits;
}

/**
 * What to tell somebody who is standing in front of their own screen.
 *
 * Says what is happening and roughly how long, because "Guidance unavailable"
 * for a service that is starting normally reads as broken -- and the honest
 * version costs nothing to show.
 */
export const coldStartNotice = "Waking the service. This takes up to a minute after a quiet spell.";
