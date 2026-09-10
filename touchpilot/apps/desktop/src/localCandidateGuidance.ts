// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import type {
  GuidanceProviderResponse,
  GuidanceRequest,
  GuidanceResult,
  GuidanceStep,
  ScreenCandidate,
} from "@toki/shared";
import {
  requiresTargetRevealAcknowledgment,
  validateGuidanceResult,
} from "@toki/ai";

import { evaluateCandidateSemanticMatch } from "./candidateIntent";
import { getGuidanceLocalizationObjective } from "./guidanceTaskPlanning";

/**
 * The guess Toki makes for free, before it sends a screenshot anywhere.
 *
 * It lived inside the window component, where nothing could test it, which is
 * how it came to be the most consequential decision in the pipeline and the
 * least examined one. Whatever it returns ends the request: the model is only
 * asked about what this cannot answer.
 */

const LOCAL_CANDIDATE_MIN_SCORE = 30;
const LOCAL_OCR_CANDIDATE_MIN_SCORE = 38;

/**
 * How sure Toki has to be before it will point at anything.
 *
 * Written once because two things have to agree on it: the safety policy that
 * refuses a weak answer, and the local shortcut below, which must not accept a
 * request it is already certain to fail. They were the same number in two
 * places, and the shortcut did not know the other one existed.
 */
export const GUIDANCE_MIN_CONFIDENCE = 0.7;

function inferCandidateRisk(candidate: ScreenCandidate): GuidanceStep["risk"] {
  const label = candidate.label.toLowerCase();

  if (/\b(delete|remove|trash|revoke)\b/.test(label)) {
    return "delete";
  }

  if (/\b(pay|payment|purchase|subscribe|checkout)\b/.test(label)) {
    return "payment";
  }

  if (/\b(send|submit|publish|post|share)\b/.test(label)) {
    return "external_send";
  }

  if (/\b(password|token|secret|security)\b/.test(label)) {
    return "security_change";
  }

  if (/\b(permission|privacy|admin|billing|account)\b/.test(label)) {
    return "permission_change";
  }

  return "safe_navigation";
}

function getCandidateScore(candidate: ScreenCandidate): number {
  return candidate.rank?.score ?? 0;
}

function isUsableLocalCandidate(candidate: ScreenCandidate): boolean {
  const score = getCandidateScore(candidate);
  const isOcrOnly = candidate.source === "ocr" || candidate.role === "ocr_text";
  const isNativeCandidate = candidate.source === "accessibility";
  const minScore = isOcrOnly
    ? LOCAL_OCR_CANDIDATE_MIN_SCORE
    : isNativeCandidate
      ? 26
      : LOCAL_CANDIDATE_MIN_SCORE;

  return score >= minScore;
}

/**
 * How sure the keyword ranker is, expressed the same way the model's answer is.
 *
 * There used to be a floor of 0.55 under this, which invented confidence for a
 * candidate that had earned none. Nothing reads better for it: a score of five
 * and a score of forty both came back as "0.55", and the number then went to
 * the safety policy as if it meant something.
 */
export function localCandidateConfidence(candidate: ScreenCandidate): number {
  return Math.min(0.92, getCandidateScore(candidate) / 70);
}

/**
 * The free first guess -- and the two things it must prove before it is allowed
 * to stand in for the model.
 *
 * This runs before any screenshot is sent, so whatever it returns ends the
 * request. That makes it the most consequential thing in the pipeline and the
 * least capable: it is a keyword ranker. It cannot read the screen, it does not
 * know what a question is, and it has no idea what was asked.
 *
 * Both conditions below were being enforced by accident, elsewhere, and the
 * accident stopped:
 *
 * 1. It has to be about what was asked. The semantic check used to run inside
 *    target verification, where it vetoed the *model's* answers too -- which was
 *    wrong, and removing it was right. But it was also the only thing keeping
 *    this guess honest. With it gone, "Answer the question on the screen"
 *    matched a Webex chat bubble in the corner of a browser: a real button, the
 *    right size, from a trusted source, and nothing whatever to do with the
 *    request. Verification accepted it, so the model was never asked.
 *
 *    So the check comes back here, where it belongs. A ranker with no
 *    understanding has to show evidence; a model that can see the screen does
 *    not.
 *
 * 2. It has to clear the bar its own answer will be held to. That Webex guess
 *    scored 31.8, which is 0.55 confidence against a floor of 0.7 -- refused,
 *    certainly, and only after the one route that could have answered was gone.
 *    A guess that cannot pass is not an answer, and taking the request with it
 *    is worse than never guessing at all.
 *
 * Failing either is not an error. It is this pass saying "ask the model", which
 * is what it should have been saying all along.
 */
export function createLocalCandidateGuidance(
  request: GuidanceRequest,
): GuidanceProviderResponse {
  const candidates = request.screen.candidates ?? [];
  const objective = getGuidanceLocalizationObjective(request);
  const usable = candidates.filter(isUsableLocalCandidate);
  const corresponding = usable.filter(
    (option) => evaluateCandidateSemanticMatch(option, objective).accepted,
  );
  // Highest score wins, rather than whichever came first. The candidate list
  // arrives in coverage order -- relevant ones, then a spread across the window
  // -- so "first" meant "furthest from everything else already picked", which
  // is how a chat bubble in the corner came to be the answer.
  const candidate =
    [...corresponding]
      .sort((a, b) => getCandidateScore(b) - getCandidateScore(a))
      .find(
        (option) =>
          localCandidateConfidence(option) >= GUIDANCE_MIN_CONFIDENCE,
      ) ?? null;

  if (candidate == null) {
    const best =
      [...usable].sort((a, b) => getCandidateScore(b) - getCandidateScore(a))[0] ??
      candidates[0];
    const detail = best
      ? ` Best local candidate was "${best.label}" (${best.source}/${best.role}) with score ${getCandidateScore(best)}, which is ${localCandidateConfidence(best).toFixed(2)} against a floor of ${GUIDANCE_MIN_CONFIDENCE}${corresponding.includes(best) ? "" : ", and shares nothing with the request"}. Reasons: ${best.rank?.reasons.join(", ") || "none"}.`
      : request.screen.candidateError
        ? ` Candidate source: ${request.screen.candidateSource ?? "unknown"}. ${request.screen.candidateError}`
        : ` Candidate source: ${request.screen.candidateSource ?? "unknown"}.`;

    return {
      mode: "unavailable",
      error: `No high-confidence local target was found.${detail}`,
      providerName: "local-candidate-ranking",
    };
  }

  const confidence = localCandidateConfidence(candidate);
  const risk = inferCandidateRisk(candidate);
  const result: GuidanceResult = {
    mode: "guide",
    summary: `Local screen candidate selected for: ${getGuidanceLocalizationObjective(request)}`,
    step: {
      instruction: `Click ${candidate.label}.`,
      target: {
        candidateId: candidate.id,
        label: candidate.label,
        x: candidate.x,
        y: candidate.y,
        width: candidate.width,
        height: candidate.height,
      },
      confidence,
      risk,
      requiresConfirmation: requiresTargetRevealAcknowledgment(risk),
    },
  };
  const validation = validateGuidanceResult(result);

  if (!validation.valid) {
    return {
      mode: "unavailable",
      error: "Local candidate produced an invalid guidance target.",
      validation,
      providerName: "local-candidate-ranking",
    };
  }

  return {
    mode: "real",
    result,
    validation,
    providerName: "local-candidate-ranking",
  };
}
