import type { VoiceRuntimeState, VoiceRuntimeStatus } from "@toki/shared";
import type { ViewportMetrics } from "./overlayGeometry";

export type TopUtilityMode = "hidden" | "peek" | "expanded";

export type TokiTopStatusMode =
  | "listening"
  | "transcribing"
  | "thinking"
  | "gesture"
  | "ready"
  | "guiding"
  | "warning"
  | "confirming"
  | "paused"
  | "error";

export type TokiTopStatusModel = {
  mode: TokiTopStatusMode;
  label: string;
  message: string;
};

export type TopUtilityModeEvent = {
  mode: TopUtilityMode;
  focused: boolean;
};

export type TopUtilityPoint = {
  x: number;
  y: number;
};

export const TOP_UTILITY_REVEAL_DWELL_MS = 160;
export const TOP_UTILITY_LEAVE_DELAY_MS = 360;
export const TOP_UTILITY_RESULT_NOTICE_MS = 3_000;

/**
 * How long a notice that asks for another attempt stays up.
 *
 * "Here is what I heard" and "I didn't catch that, hold Option and speak
 * again" used to share the three seconds above, and they are not the same kind
 * of sentence. A readout confirms something that already worked; glancing at it
 * is optional. The retry notice is the only evidence anything happened at all
 * -- somebody taps Option, looks down at the keyboard, looks back up, and the
 * panel has already cleaned itself away. What they experience is a product
 * that did nothing, on the one interaction where it most needs to answer.
 *
 * Eight seconds, matching what a guidance failure gets, because they are the
 * same situation: Toki asking the person to act, which takes as long as a
 * person takes.
 */
export const TOP_UTILITY_RETRY_NOTICE_MS = 8_000;

/**
 * How long a transient voice status may hold the panel open.
 *
 * The split exists because the two transient statuses ask different things of
 * the person reading them -- see the constants above.
 */
export function transientVoiceNoticeDurationMs(
  status: VoiceRuntimeStatus,
): number {
  return status === "no_speech"
    ? TOP_UTILITY_RETRY_NOTICE_MS
    : TOP_UTILITY_RESULT_NOTICE_MS;
}

/**
 * How long the open panel waits before collapsing itself.
 *
 * Long enough to read the two lines it shows and reach a control, short enough
 * that glancing at it does not leave something hanging over the work. It never
 * fires while a recording is running, a request is out, a warning is waiting to
 * be acknowledged, or the pointer is over the panel -- reading is
 * indistinguishable from inactivity, and vanishing mid-sentence is worse than
 * lingering.
 */
export const TOP_UTILITY_IDLE_COLLAPSE_MS = 5_000;

const TOP_EDGE_TRIGGER_HEIGHT = 20;
const TOP_EDGE_TRIGGER_HALF_WIDTH = 220;
export const TOP_UTILITY_EXPANDED_WIDTH = 400;
export const TOP_UTILITY_EXPANDED_HEIGHT = 218;
const EXPANDED_SURFACE_TOP = 0;
const EXPANDED_SURFACE_EXIT_PADDING = 20;

/**
 * What the panel falls back to when nobody is pointing at it.
 *
 * Hidden when Toki has nothing to say, because a bar sitting over somebody's
 * menu bar forever is clutter they did not ask for.
 *
 * The exception is a judgement still waiting to be made. The panel is the only
 * way to reach the dial, and a status line expires on its own a few seconds
 * after an answer arrives -- so the panel used to vanish while the answer it
 * was judging was still held, taking the dial with it and stranding the
 * judgement. Reaching the dial again meant asking Toki something else, which
 * replaces the very answer somebody was trying to score.
 */
export function getPassiveTopUtilityMode(
  status: TokiTopStatusModel | null,
  judgementPending: boolean = false,
): TopUtilityMode {
  if (judgementPending) {
    return "peek";
  }

  return status == null ? "hidden" : "peek";
}

export function isTransientVoiceTopStatus(
  status: VoiceRuntimeStatus,
): boolean {
  return status === "command_ready" || status === "no_speech";
}

export function settleTransientVoiceTopStatus(
  current: VoiceRuntimeState,
  expectedStatus: VoiceRuntimeStatus,
): VoiceRuntimeState {
  if (
    current.status !== expectedStatus ||
    !isTransientVoiceTopStatus(current.status)
  ) {
    return current;
  }

  return {
    ...current,
    enabled: false,
    status: "idle",
    activationSource: undefined,
    pendingCommand: undefined,
    error: undefined,
  };
}

export function isTopUtilityRevealPoint(
  point: TopUtilityPoint,
  viewport: ViewportMetrics,
): boolean {
  const centerX = viewport.width / 2;

  return (
    point.y >= 0 &&
    point.y <= TOP_EDGE_TRIGGER_HEIGHT &&
    Math.abs(point.x - centerX) <= TOP_EDGE_TRIGGER_HALF_WIDTH
  );
}

/**
 * Whether the pointer is still on the expanded panel.
 *
 * `expandedHeight` is how tall the panel actually is, which the panel itself
 * measures and reports. It used to be assumed: this read a constant, so the
 * region stopped a little over two hundred points down however tall the panel
 * really was. That was close enough while the panel was a row of buttons and
 * badly wrong once it grew a list of controls -- the pointer would be plainly
 * inside the black, on the row it was reaching for, and counted as having
 * left. The panel then vanished a third of a second later, every time,
 * exactly as somebody went to choose an answer.
 *
 * The constant is kept as the default, for the first moments before the panel
 * has measured itself and for callers that have no height to give.
 */
export function isInsideExpandedTopUtility(
  point: TopUtilityPoint,
  viewport: ViewportMetrics,
  expandedHeight: number = TOP_UTILITY_EXPANDED_HEIGHT,
): boolean {
  const left = (viewport.width - TOP_UTILITY_EXPANDED_WIDTH) / 2;
  const right = left + TOP_UTILITY_EXPANDED_WIDTH;
  // A reported height of nothing means nothing has been measured yet, and a
  // region shorter than the collapsed panel would be a region nobody is ever
  // inside.
  const height =
    Number.isFinite(expandedHeight) && expandedHeight > 0
      ? Math.max(expandedHeight, TOP_UTILITY_EXPANDED_HEIGHT)
      : TOP_UTILITY_EXPANDED_HEIGHT;
  const bottom =
    EXPANDED_SURFACE_TOP + height + EXPANDED_SURFACE_EXIT_PADDING;

  return (
    point.x >= left - EXPANDED_SURFACE_EXIT_PADDING &&
    point.x <= right + EXPANDED_SURFACE_EXIT_PADDING &&
    point.y >= 0 &&
    point.y <= bottom
  );
}
