import { invoke } from "@tauri-apps/api/core";
import type {
  DisplayContext,
  GuidanceScreenContext,
  ScreenshotCapture,
} from "@toki/shared";
import { fuseCandidateEvidence } from "./candidateFusion";
import { rankScreenCandidates } from "./candidateRanking";

type ScreenCandidateResult = Pick<
  GuidanceScreenContext,
  "candidates" | "candidateSource" | "candidateEvidence" | "candidateError"
>;

/**
 * Everything that was collected, ranked, alongside the few that were sent.
 *
 * Kept apart from `ScreenCandidateResult` on purpose: that type is spread
 * straight into the request, and a field added to it would travel to the model
 * and be paid for. This one never leaves the machine.
 *
 * It exists because "Toki did not offer the right control" has two causes with
 * opposite fixes -- collected and cut by the budget, or never collected at all
 * -- and the difference is invisible from the twenty that were sent.
 */
export type ScreenCandidateCollection = ScreenCandidateResult & {
  candidatePool: GuidanceScreenContext["candidates"];
};

const MAX_LIVE_GUIDANCE_CANDIDATES = 20;

export async function collectScreenCandidatesForGuidance(
  screenshot: ScreenshotCapture,
  display: DisplayContext,
  goal: string,
  appName?: string | null,
): Promise<ScreenCandidateCollection> {
  try {
    const result = await invoke<ScreenCandidateResult>("collect_screen_candidates", {
      request: {
        imageBase64: screenshot.imageBase64,
        imageWidth: screenshot.imageWidth,
        imageHeight: screenshot.imageHeight,
        displayWidth: display.width,
        displayHeight: display.height,
        scaleFactor: display.scaleFactor,
        appName: appName ?? screenshot.activeWindow?.appName,
      },
    });
    const fused = fuseCandidateEvidence(
      result.candidates,
      result.candidateSource ?? "none",
      screenshot.capturedAt,
    );
    const rankedCandidates = rankScreenCandidates(
      fused.candidates,
      goal,
      MAX_LIVE_GUIDANCE_CANDIDATES,
    );
    /*
     * The same ranking with nothing cut, so a control that missed the budget
     * carries the position it missed it by. "The right answer was twenty-third"
     * and "the right answer was two hundredth" point at completely different
     * problems, and without a rank the two are the same sentence.
     *
     * A second pass rather than the first twenty of this one: the sent list is
     * chosen for coverage as well as score, so it is not this list's prefix.
     * The cost is a map and a sort over a few hundred small objects.
     */
    const candidatePool = rankScreenCandidates(
      fused.candidates,
      goal,
      Number.MAX_SAFE_INTEGER,
    );

    return {
      ...result,
      ...fused,
      candidates: rankedCandidates,
      candidatePool,
      candidateEvidence: {
        ...fused.candidateEvidence,
        returnedCount: rankedCandidates.length,
      },
    };
  } catch (error) {
    return {
      candidates: [],
      candidatePool: [],
      candidateSource: "unavailable",
      candidateError: error instanceof Error ? error.message : String(error),
    };
  }
}
