// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import type {
  CaptureMetadata,
  GuidanceRequest,
  ScreenCandidate,
} from "@toki/shared";

import { clampScore, verdictForScore } from "./labelScore";

/**
 * A judgement somebody made by hand about whether Toki was right.
 *
 * The debug panel has always had a useful/wrong control and it has always been
 * a highlighted button and nothing else -- pressed, forgotten, and gone at the
 * next command. Every press is a labelled example of a real screen, a real
 * request, and a real decision, which is the one kind of data that cannot be
 * generated later or bought. This keeps them.
 *
 * The shape is chosen for what a comparison or a fine-tune actually needs
 * rather than for what happens to be in the snapshot: what was asked, what the
 * model was given to choose from, what it chose, and whether that was right.
 * A refusal is a labelled example too -- "it found nothing and that was wrong"
 * is exactly as informative as a bad pick, and rarer.
 *
 * No pixels and no audio. The evidence is text and geometry, which is what the
 * decision was made from anyway; a folder of screenshots of somebody's work is
 * a liability rather than a dataset.
 */

/**
 * Two, since the dial replaced the two buttons.
 *
 * A version-1 row carries only `verdict`; a version-2 row carries `score` as
 * well and derives the verdict from it. Anything reading the file has to cope
 * with both, because the earlier rows are real judgements and throwing them
 * away to simplify a reader would be the expensive kind of tidy.
 */
export const guidanceLabelVersion = 2 as const;

/**
 * Whether this build keeps labelled examples at all.
 *
 * Off unless the build was made with `VITE_TOKI_LABELLING=1`, which is a
 * developer's own `.env` and never a release. Not a preference and not a
 * toggle -- a setting somebody could switch on is a setting that ships, and
 * "Open Debug" is a permanent item in the tray menu of every build, so the
 * panel this lives in is reachable by anyone who downloads the app.
 *
 * Read through a function rather than inlined so the decision has one name and
 * one place, and so a shipped build can be checked by searching for it.
 */
export function isLabellingBuild(env: Record<string, unknown>): boolean {
  const value = env?.VITE_TOKI_LABELLING;

  return value === "1" || value === "true" || value === true;
}



export type GuidanceVerdict = "useful" | "wrong";

/**
 * Which control should have won, when the answer was wrong.
 *
 * The reason this exists: "wrong" on its own says the pick was bad and nothing
 * about what to do next, and the two causes need opposite fixes. If the right
 * control was in the list and was not chosen, that is a prompt or a model
 * problem. If it was never in the list, no model on earth fixes it -- and the
 * candidate budget is twenty out of the two hundred and thirty-seven the
 * accessibility walk now collects, so that is not a remote possibility.
 *
 * Absent on a "useful" row, where the answer is already recorded as `chosen`.
 * Absent on a "wrong" row too, until somebody says: pressing the button is one
 * judgement and naming the right control is a second, and losing the first
 * because the second never came would be the worse trade.
 */
export type ShouldHaveChosen =
  | { kind: "candidate"; candidateId: string }
  /** Not among anything that was collected, let alone sent. */
  | { kind: "not-offered" };

/**
 * How many of the collected-but-not-sent controls are kept on a row.
 *
 * The pool is every control the walk found -- 237 on a rich web page -- and
 * writing all of them costs roughly 35 KB a row, which is 17 MB across five
 * hundred. Affordable, but most of the tail is never looked at: it is ranked,
 * so the controls that nearly made the budget are at the front and they are
 * the ones that answer "how close was it".
 *
 * Whatever somebody actually marked is kept regardless of where it ranked.
 * Losing the one row anybody pointed at, to save a few kilobytes, would defeat
 * the entire point of collecting these.
 */
export const maxRecordedPool = 120;

export type LabelledCandidate = {
  id: string;
  label: string;
  role: string;
  source: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rankScore: number | null;
  rankReasons: string[];
};

export type GuidanceLabel = {
  version: typeof guidanceLabelVersion;
  recordedAt: string;
  traceId: string | null;
  verdict: GuidanceVerdict;
  /**
   * How right it was, nought to a hundred, straight off the dial.
   *
   * The verdict above is derived from this at the midpoint. Both are stored:
   * the verdict so every reader keeps working, the score so the midpoint can
   * be moved later by re-reading the file rather than re-labelling it.
   */
  score: number;
  /** What was asked, in the person's own words. */
  goal: string;
  /** Where it was asked, so a failure can be attributed to an application. */
  context: {
    app: string | null;
    window: string | null;
    displayWidth: number | null;
    displayHeight: number | null;
  };
  /** Which model answered, so two of them can be compared on the same rows. */
  provider: { mode: string; name: string | null };
  /** Everything the decision was made from: the controls that were sent. */
  candidates: LabelledCandidate[];
  /**
   * Controls that were collected and then cut by the budget, ranked.
   *
   * This is what separates the two ways of never being offered. A control
   * sitting here means the walk found it and the slice of twenty dropped it,
   * which is a budget to change. A control in neither list was never found at
   * all, which is the probe or the OCR.
   */
  pool: LabelledCandidate[];
  /** How many were collected in total, before anything was cut or capped. */
  poolTotal: number;
  /** What it chose. Null when it refused to choose. */
  chosen: {
    candidateId: string | null;
    label: string;
    x: number;
    y: number;
    width: number;
    height: number;
    confidence: number | null;
  } | null;
  /** Why it refused, when it did. */
  refusal: string | null;
  /**
   * The correction, when one was given. Null until somebody makes it.
   *
   * A later row for the same `traceId` supersedes an earlier one, so the way
   * a correction arrives is as a second row. Read the file keeping the last
   * row per trace.
   */
  shouldHaveChosen: ShouldHaveChosen | null;
  /**
   * Whatever the person wanted to say, in their own words.
   *
   * Worth more than it looks. Picking a candidate id only works when the right
   * control was collected -- and the case this whole file exists to count is
   * the one where it was not, where there is no id to point at and a sentence
   * is the only way to record what should have happened. It is also the only
   * field that can say *why*, which no amount of structure will.
   */
  note: string | null;
};

/** The parts of a debug snapshot a label is built from. */
export type LabelSource = {
  guidanceRequest: GuidanceRequest | null;
  /** Everything collected and ranked, including what the budget cut. */
  guidanceCandidatePool?: ScreenCandidate[];
  guidanceResult: { step?: { target?: unknown; confidence?: number } | null } | null;
  guidanceProviderMode: string;
  guidanceProviderName: string | null;
  guidanceProviderError: string | null;
  guidanceFixture: string;
  captureMetadata: CaptureMetadata | null;
};

function readCandidate(candidate: ScreenCandidate): LabelledCandidate {
  return {
    id: candidate.id,
    label: candidate.label,
    role: candidate.role,
    // Absent means the collector did not say. Recorded as "unknown" rather
    // than dropped, because "which sources were on offer" is one of the
    // questions these rows exist to answer.
    source: candidate.source ?? "unknown",
    x: candidate.x,
    y: candidate.y,
    width: candidate.width,
    height: candidate.height,
    rankScore: candidate.rank?.score ?? null,
    rankReasons: [...(candidate.rank?.reasons ?? [])],
  };
}

function readTarget(result: LabelSource["guidanceResult"]) {
  const step = result?.step;
  const target = step?.target as
    | {
        candidateId?: string | null;
        label?: string;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
      }
    | null
    | undefined;

  if (
    target == null ||
    typeof target.x !== "number" ||
    typeof target.y !== "number" ||
    typeof target.width !== "number" ||
    typeof target.height !== "number"
  ) {
    return null;
  }

  return {
    candidateId: target.candidateId ?? null,
    label: target.label ?? "",
    x: target.x,
    y: target.y,
    width: target.width,
    height: target.height,
    confidence: typeof step?.confidence === "number" ? step.confidence : null,
  };
}

/**
 * Tidy a note, or treat it as absent.
 *
 * Collapsed and trimmed for the same reason a typed command is: a text field
 * collects whatever a keyboard produced. Capped because a note is a sentence
 * about one answer, and anything past this is a paste.
 */
const maxNoteLength = 500;

function readNote(note: string | null): string | null {
  if (note == null) {
    return null;
  }

  const text = note.replace(/\s+/gu, " ").trim();

  return text.length === 0 ? null : text.slice(0, maxNoteLength);
}

/**
 * Keep the head of the pool, and whatever was marked.
 *
 * Ranked, so the head is the controls that came closest to the budget -- the
 * ones that answer "how near was it" rather than the long tail nobody reads.
 * The marked one is kept wherever it ranked: dropping the single row somebody
 * pointed at, to save a few kilobytes, would defeat the point of the file.
 */
function capPool(
  pool: LabelledCandidate[],
  correction: ShouldHaveChosen | null,
): LabelledCandidate[] {
  if (pool.length <= maxRecordedPool) {
    return pool;
  }

  const kept = pool.slice(0, maxRecordedPool);

  if (correction?.kind !== "candidate") {
    return kept;
  }

  if (kept.some((candidate) => candidate.id === correction.candidateId)) {
    return kept;
  }

  const marked = pool.find(
    (candidate) => candidate.id === correction.candidateId,
  );

  return marked == null ? kept : [...kept, marked];
}

/**
 * Check the correction before keeping it.
 *
 * Two ways to be handed something meaningless. Naming a control that was never
 * sent contradicts the row it sits in -- the candidate list is right there and
 * it does not contain it -- and naming the one Toki already chose says "this
 * was wrong, and it should have been this" about the same control, which is a
 * "useful" pressed by mistake. Either would look like a gold answer later and
 * quietly poison a comparison.
 */
function readCorrection({
  shouldHaveChosen,
  candidates,
  pool,
  chosen,
}: {
  shouldHaveChosen: ShouldHaveChosen | null;
  candidates: LabelledCandidate[];
  pool: LabelledCandidate[];
  chosen: GuidanceLabel["chosen"];
}): ShouldHaveChosen | null {
  if (shouldHaveChosen == null || shouldHaveChosen.kind === "not-offered") {
    return shouldHaveChosen;
  }

  // Either list is a real answer. Naming one that was sent says the model
  // chose badly; naming one that was only collected says the budget did.
  const named = [...candidates, ...pool].some(
    (candidate) => candidate.id === shouldHaveChosen.candidateId,
  );

  if (!named) {
    return null;
  }

  if (chosen?.candidateId === shouldHaveChosen.candidateId) {
    return null;
  }

  return shouldHaveChosen;
}

/**
 * Whether this snapshot holds an answer anybody can be right or wrong about.
 *
 * Split out of `buildGuidanceLabel` because two callers need the question
 * without the row. The overlay holds the last judgeable answer so it can still
 * be judged after the screen moves on, and the panel greys its dial out when
 * there is nothing there -- and both of those have to agree, exactly, with
 * what the builder will accept. Asking in two places and answering in two
 * ways would mean a panel inviting a judgement the builder then discards.
 *
 * Deliberately says nothing about the build or the score. Those are facts
 * about the caller, not about the screen.
 */
export function canJudge(snapshot: LabelSource): boolean {
  // Mock guidance proves plumbing and nothing else; a fixture is a shape, not
  // a screen.
  if (snapshot.guidanceProviderMode === "mock") {
    return false;
  }

  if (snapshot.guidanceFixture !== "safe") {
    return false;
  }

  const goal = snapshot.guidanceRequest?.goal?.trim() ?? "";

  if (snapshot.guidanceRequest == null || goal.length === 0) {
    return false;
  }

  // Neither a target nor a stated reason for having none: nothing happened
  // here that anybody can be right or wrong about. A refusal with a reason
  // counts -- "it found nothing and that was wrong" is a row worth keeping.
  return (
    readTarget(snapshot.guidanceResult) != null ||
    snapshot.guidanceProviderError != null
  );
}

/**
 * Build a label, or refuse to.
 *
 * Refused for anything that is not a real decision about a real screen. A
 * dataset with mock rows in it is worse than no dataset: the rows look
 * identical to the good ones and quietly teach the wrong thing, and nobody
 * finds out until a comparison comes back inexplicable.
 */
export function buildGuidanceLabel({
  snapshot,
  score,
  recordedAt,
  shouldHaveChosen = null,
  note = null,
  enabled = false,
}: {
  snapshot: LabelSource;
  /** Straight off the dial. The verdict is derived from it, never passed in. */
  score: number;
  recordedAt: string;
  shouldHaveChosen?: ShouldHaveChosen | null;
  note?: string | null;
  /**
   * Whether this build keeps anything. Defaults to no.
   *
   * Deliberately not read from the environment in here. The window reads
   * `import.meta.env` directly so the compiler can fold the comparison and
   * drop the whole feature from a release bundle, and an indirection through
   * this module would defeat that. Failing closed means a caller that forgets
   * to pass it keeps nothing, which is the safe direction to be wrong in.
   */
  enabled?: boolean;
}): GuidanceLabel | null {
  // A build that does not collect cannot be made to collect by pressing
  // anything. Checked here as well as at the call site, because this is the
  // function that produces the thing written to disk.
  if (!enabled) {
    return null;
  }

  // A score that is not a number is refused rather than nudged to something
  // reasonable. `clampScore` answers the midpoint for nonsense, which is right
  // for a dial being dragged and wrong for a row being written: the midpoint
  // derives to "useful", so a corrupt value would file itself as Toki having
  // been right. A judgement nobody made is worse than a judgement missing.
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return null;
  }

  if (!canJudge(snapshot)) {
    return null;
  }

  // Narrowed by `canJudge` above, which is the one place these gates live.
  const request = snapshot.guidanceRequest!;
  const goal = request.goal!.trim();
  const chosen = readTarget(snapshot.guidanceResult);

  const window = snapshot.captureMetadata?.activeWindow ?? null;
  const candidates = (request.screen?.candidates ?? []).map(readCandidate);
  const sentIds = new Set(candidates.map((candidate) => candidate.id));
  /*
   * What was collected and then cut. The sent ones are already recorded above,
   * so keeping them twice would double the row for nothing.
   */
  const cut = (snapshot.guidanceCandidatePool ?? [])
    .filter((candidate) => !sentIds.has(candidate.id))
    .map(readCandidate);
  const correction = readCorrection({
    shouldHaveChosen,
    candidates,
    pool: cut,
    chosen,
  });
  const pool = capPool(cut, correction);

  return {
    version: guidanceLabelVersion,
    recordedAt,
    traceId: request.traceId ?? null,
    verdict: verdictForScore(score),
    score: clampScore(score),
    goal,
    context: {
      app: window?.appName ?? null,
      window: window?.title ?? null,
      displayWidth: request.screen?.display?.width ?? null,
      displayHeight: request.screen?.display?.height ?? null,
    },
    provider: {
      mode: snapshot.guidanceProviderMode,
      name: snapshot.guidanceProviderName,
    },
    candidates,
    pool,
    poolTotal: candidates.length + cut.length,
    chosen,
    refusal: chosen == null ? snapshot.guidanceProviderError : null,
    shouldHaveChosen: correction,
    note: readNote(note),
  };
}
