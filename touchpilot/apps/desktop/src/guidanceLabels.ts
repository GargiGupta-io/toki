// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import type {
  CaptureMetadata,
  GuidanceRequest,
  ScreenCandidate,
} from "@toki/shared";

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

export const guidanceLabelVersion = 1 as const;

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
  /** Everything the decision was made from. */
  candidates: LabelledCandidate[];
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
};

/** The parts of a debug snapshot a label is built from. */
export type LabelSource = {
  guidanceRequest: GuidanceRequest | null;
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
 * Build a label, or refuse to.
 *
 * Refused for anything that is not a real decision about a real screen. A
 * dataset with mock rows in it is worse than no dataset: the rows look
 * identical to the good ones and quietly teach the wrong thing, and nobody
 * finds out until a comparison comes back inexplicable.
 */
export function buildGuidanceLabel({
  snapshot,
  verdict,
  recordedAt,
  enabled = false,
}: {
  snapshot: LabelSource;
  verdict: GuidanceVerdict;
  recordedAt: string;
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

  // Mock guidance proves plumbing and nothing else; a fixture is a shape, not
  // a screen.
  if (snapshot.guidanceProviderMode === "mock") {
    return null;
  }

  if (snapshot.guidanceFixture !== "safe") {
    return null;
  }

  const request = snapshot.guidanceRequest;
  const goal = request?.goal?.trim() ?? "";

  if (request == null || goal.length === 0) {
    return null;
  }

  const chosen = readTarget(snapshot.guidanceResult);

  // Neither a target nor a stated reason for having none: nothing happened
  // here that anybody can be right or wrong about.
  if (chosen == null && snapshot.guidanceProviderError == null) {
    return null;
  }

  const window = snapshot.captureMetadata?.activeWindow ?? null;

  return {
    version: guidanceLabelVersion,
    recordedAt,
    traceId: request.traceId ?? null,
    verdict,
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
    candidates: (request.screen?.candidates ?? []).map(readCandidate),
    chosen,
    refusal: chosen == null ? snapshot.guidanceProviderError : null,
  };
}
