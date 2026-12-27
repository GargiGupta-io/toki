// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import type { GuidanceRequest, ScreenCandidate } from "@toki/shared";

import { verdictForScore } from "./labelScore";

/**
 * The controls somebody can point at when saying what Toki should have done.
 *
 * This exists because naming the right control was only ever possible in the
 * debug window. The notch panel could score an answer and write a sentence
 * about it, and could not say which control should have won -- so every row
 * made from the panel came out uncorrected, which looked exactly like nobody
 * bothering and was actually the surface being unable to record it.
 *
 * Fixing that means the list has to reach the panel, and the panel is a notch:
 * a different window from the one holding the candidates, a few hundred pixels
 * wide, and fed by events. So this is a projection -- the smallest thing that
 * can be rendered as a list of choices and turned back into a `candidateId`.
 * Geometry, rank scores and reasons all stay in the overlay; none of them help
 * somebody recognise a control by name.
 */
export type LabelChoice = {
  id: string;
  label: string;
  role: string;
  /**
   * Whether the model was given this one.
   *
   * The whole reason the cut pool is recorded. Marking a control that was sent
   * says the model chose badly out of a list containing the answer; marking
   * one that was only collected says the budget threw the answer away before
   * the model ever saw it. Those need opposite fixes, so the panel has to show
   * which is which rather than presenting one undifferentiated list.
   */
  sent: boolean;
};

/** What the panel needs out of a snapshot. A subset, so a test can build one. */
export type LabelChoiceSource = {
  guidanceRequest: GuidanceRequest | null;
  guidanceCandidatePool?: ScreenCandidate[];
};

function readChoice(candidate: ScreenCandidate, sent: boolean): LabelChoice {
  return {
    id: candidate.id,
    label: candidate.label,
    role: candidate.role,
    sent,
  };
}

/**
 * Every control that could be the answer, sent ones first.
 *
 * Sent first because that is the ranked order the model saw, so the top of the
 * list is where the answer most often is, and somebody scanning stops early.
 * Nothing is capped or dropped: a hidden choice would push somebody towards
 * "it was in neither list", which is the one answer that cannot be checked
 * against the row afterwards and the one that would be most damaging to get
 * wrong. A long list is a scrollbar; a truncated list is bad data.
 */
export function labelChoicesFor(snapshot: LabelChoiceSource): LabelChoice[] {
  const sent = (snapshot.guidanceRequest?.screen?.candidates ?? []).map(
    (candidate) => readChoice(candidate, true),
  );
  const sentIds = new Set(sent.map((choice) => choice.id));

  // The pool is everything collected, which includes the ones that were then
  // sent. Listing those twice would put the same control in both groups and
  // make the sent flag meaningless.
  const cut = (snapshot.guidanceCandidatePool ?? [])
    .filter((candidate) => !sentIds.has(candidate.id))
    .map((candidate) => readChoice(candidate, false));

  return [...sent, ...cut];
}

/**
 * Narrowing a few hundred controls by typing part of a name.
 *
 * The accessibility walk collects over two hundred on a rich page, and asking
 * somebody to scroll that in a notch is asking them to press "it was in
 * neither list" instead. Matching on the label and the role, case-folded,
 * because a role is sometimes the only thing that distinguishes two buttons
 * with the same name.
 */
export function filterLabelChoices(
  choices: LabelChoice[],
  query: string,
): LabelChoice[] {
  const needle = query.trim().toLowerCase();

  if (needle.length === 0) {
    return choices;
  }

  return choices.filter(
    (choice) =>
      choice.label.toLowerCase().includes(needle) ||
      choice.role.toLowerCase().includes(needle),
  );
}

/**
 * Whether "which one should it have been" is a question with an answer.
 *
 * Only below the midpoint, where the dial says the answer was wrong. Above it
 * the row already records what Toki chose and says that choice was broadly
 * right, so a correction naming a different control contradicts the row it
 * sits in -- and a contradictory row is worse than a missing correction,
 * because it reads as a gold answer later.
 *
 * Tied to the dial rather than to a separate switch so that dragging back up
 * past the midpoint takes the question away with it, instead of leaving a
 * correction attached to an answer now recorded as having worked.
 */
export function correctionIsAnswerable(score: number): boolean {
  return verdictForScore(score) === "wrong";
}
