// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * Speaking first.
 *
 * Everything Toki has ever said has been an answer. Somebody holds a key, asks
 * a question, and is answered -- which makes it a tool that is very good at
 * waiting. The thing it is measured against speaks before it is spoken to, and
 * that one difference is most of why a room with JARVIS in it feels inhabited
 * and a machine with an assistant installed does not.
 *
 * It is also the single fastest way to make software insufferable. An
 * assistant that greets you every time you touch the mouse is a novelty for one
 * afternoon and uninstalled on the second, so the rule matters more than the
 * feature:
 *
 *   It may only speak unprompted when it knows something the person does not,
 *   and never twice about the same thing.
 *
 * "You were away" is knowledge -- they were not here to see the time pass.
 * "You are back" is not; they know. So the greeting is built from the gap, and
 * a gap too short to have been noticed produces nothing at all.
 */

export const greetingPolicy = Object.freeze({
  /**
   * The shortest absence worth remarking on.
   *
   * Below this somebody has glanced away, not left. Fifteen minutes is also
   * roughly when a screen locks itself, so it lines up with the moment the
   * machine already agrees they are gone.
   */
  minimumAwayMs: 15 * 60 * 1000,
  /**
   * Past this, saying how long is silly rather than useful.
   *
   * "You were away for four days" is a fact about their weekend, not about
   * their work, and it reads as a machine keeping score.
   */
  longAbsenceMs: 20 * 60 * 60 * 1000,
});

export type GreetingInput = {
  /** How long the screen was locked or the machine idle. */
  awayMs: number;
  /** Local hour, 0-23, for the part of the day. */
  hour: number;
  /** What they were doing when they left. Absent on a first run. */
  lastGoal?: string | null;
  /** Whether this absence has already been greeted. */
  alreadyGreeted: boolean;
};

function partOfDay(hour: number): string {
  if (hour < 5) return "late";
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  return "evening";
}

/**
 * What to say, or nothing.
 *
 * Nothing is the common answer and the important one. A greeting that fires on
 * a short gap, or twice for the same absence, is the failure this whole module
 * is shaped to avoid.
 */
export function greetingFor(input: GreetingInput): string | null {
  if (input.alreadyGreeted) {
    return null;
  }

  if (input.awayMs < greetingPolicy.minimumAwayMs) {
    return null;
  }

  const when = partOfDay(input.hour);
  const opening =
    when === "late"
      ? "Still up."
      : when === "morning"
        ? "Morning."
        : when === "afternoon"
          ? "Welcome back."
          : "Evening.";

  // Only offered when it is short enough to be about this stretch of work
  // rather than about their life.
  const last =
    input.awayMs <= greetingPolicy.longAbsenceMs && input.lastGoal?.trim()
      ? ` Last time you were looking for ${input.lastGoal.trim().replace(/[.?!]+$/u, "")}.`
      : "";

  return `${opening}${last}`;
}
