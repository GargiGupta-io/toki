// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * The first five minutes.
 *
 * Sign in, say where you heard about Toki, choose its colour, meet it, and then
 * hand over to the permissions in the notch. Four screens in a window and one
 * handoff, in that order.
 *
 * The order is the argument. Nothing is asked for until there is something to
 * lose by walking away: the account comes first because everything else is
 * pointless without it, the colour before the greeting because the greeting is
 * the first time the creature appears and it should already be yours, and the
 * permissions last -- in the notch, where Toki actually lives -- because that
 * is the only step where macOS puts its own dialog on screen and the app should
 * get out of its way.
 */

export type FirstRunStep =
  | "welcome"
  | "colour"
  | "greeting"
  /** Not a screen. The window closes and the notch takes over. */
  | "handoff"
  | "done";


/**
 * The colours Toki can be.
 *
 * Four, not a picker. A wheel makes somebody stop and design something; four
 * makes them point at the one they like and move on, which is the whole
 * intention of asking at the start rather than burying it in settings.
 *
 * A sunset, taken from a photograph exactly as it was sampled. These are the
 * owner's picks and they arrive unaltered, which is a deliberate reversal: an
 * earlier version quietly rewrote half of them to satisfy rules that were
 * taste rather than necessity, and a palette that silently becomes a different
 * palette is worse than one that admits what it costs.
 *
 * Mauve and Plum were sampled at 0.15 saturation and read as grey rather than
 * as colours -- the owner called them dull twice. Both were raised to 0.75 to
 * sit in the same band as Cream and Coral, keeping their sampled hues of 332
 * and 312 exactly. The hues are still the photograph's; only the intensity is
 * not. That is the one alteration this palette admits to.
 *
 * What each one costs, measured against the blue the creature is drawn in
 * (#2A9BFF, saturation 1.00, lightness 0.58):
 *
 *   Mauve  0.81 lightness. Contrast 1.84 against a white document, so on a
 *          pale background it is found by movement before colour.
 *   Cream  0.89 lightness. Contrast 1.25 against white -- the palest of the
 *          four, and the one most nearly invisible on a white page.
 *   Coral  Its listening tone sits 15 degrees from the red this interface uses
 *          for "something failed" -- the narrowest gap in the set, so a
 *          failure is read from the card rather than from hue.
 *   Plum   0.31 lightness. Contrast 1.96 against a dark window, the mirror of
 *          Cream's problem: it is the one that disappears in dark mode.
 *
 * None of that is a fault to be fixed in code. It is what choosing a sunset
 * costs, and it is visible the moment the creature is on screen.
 *
 * Mauve is first and is the default.
 */
export const firstRunColours = Object.freeze([
  { id: "mauve", label: "Mauve", hex: "#F3AACC" },
  { id: "cream", label: "Cream", hex: "#FAE2CB" },
  { id: "coral", label: "Coral", hex: "#F4835B" },
  { id: "plum", label: "Plum", hex: "#8A1472" },
] as const);

export type FirstRunColourId = (typeof firstRunColours)[number]["id"];

export const defaultColourId: FirstRunColourId = "mauve";

export type FirstRunState = {
  step: FirstRunStep;
  signedIn: boolean;
  colour: FirstRunColourId;
};

export const initialFirstRun: FirstRunState = Object.freeze({
  step: "welcome",
  signedIn: false,
  colour: defaultColourId,
});

/**
 * The next screen, given what has happened.
 *
 * A function of the state rather than a counter, so a session that resumes --
 * signed in already, colour already chosen -- lands where it should instead of
 * replaying screens somebody has answered.
 */
export function nextFirstRunStep(state: FirstRunState): FirstRunStep {
  switch (state.step) {
    case "welcome":
      /*
       * Always shown, and never skipped for somebody who is already signed in.
       *
       * It used to advance itself the moment an account existed, which meant a
       * replay -- or anybody returning -- opened on the second screen. The
       * introduction begins by saying what Toki is; jumping past that because
       * the account happens to exist starts a conversation in the middle.
       */
      return state.signedIn ? "colour" : "welcome";
    case "colour":
      return "greeting";
    case "greeting":
      return "handoff";
    default:
      return "done";
  }
}

export function advanceFirstRun(state: FirstRunState): FirstRunState {
  return { ...state, step: nextFirstRunStep(state) };
}


export function chooseColour(
  state: FirstRunState,
  colour: FirstRunColourId,
): FirstRunState {
  // Not advanced here. The creature changes colour under the dots so the choice
  // can be seen and changed before it is taken.
  return { ...state, colour };
}

export function findColour(id: FirstRunColourId) {
  return firstRunColours.find((colour) => colour.id === id) ?? firstRunColours[0];
}

/** Whether the window should be on screen at all. */
export function isFirstRunVisible(state: FirstRunState): boolean {
  return state.step !== "handoff" && state.step !== "done";
}

const STORAGE_KEY = "toki.firstRun";

/**
 * What is remembered, and what is not.
 *
 * The colour and the answer, because they are decisions. Not the step: a first
 * run interrupted half way through should start again rather than resume into
 * the middle of a sentence, and the steps it replays are three clicks.
 */
export function readFirstRun(
  storage: Pick<Storage, "getItem"> | null = globalThis.localStorage ?? null,
): FirstRunState {
  try {
    const raw = storage?.getItem(STORAGE_KEY);

    if (raw == null) {
      return initialFirstRun;
    }

    const saved = JSON.parse(raw) as Partial<FirstRunState> & { completed?: boolean };
    const colour = firstRunColours.some((entry) => entry.id === saved.colour)
      ? (saved.colour as FirstRunColourId)
      : defaultColourId;

    return {
      ...initialFirstRun,
      colour,
      step: saved.completed ? "done" : "welcome",
    };
  } catch {
    return initialFirstRun;
  }
}

export function writeFirstRun(
  state: FirstRunState,
  storage: Pick<Storage, "setItem"> | null = globalThis.localStorage ?? null,
): void {
  try {
    storage?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        colour: state.colour,
        completed: state.step === "handoff" || state.step === "done",
      }),
    );
  } catch {
    // Storage refused. The first run works for this launch and asks again next
    // time, which is a better failure than refusing to start.
  }
}

/**
 * Change the creature's colour and leave every other decision alone.
 *
 * The colour is asked for once during the introduction, which is the right
 * moment to ask and the wrong moment to be the only one -- somebody who picked
 * blue in their first thirty seconds should not have to replay an introduction
 * to change their mind.
 *
 * Written through the state that is already stored rather than from a fresh
 * one, because `writeFirstRun` derives "has the introduction been completed"
 * from the step it is handed. Passing a made-up state here would recolour the
 * creature and start the introduction again on the next launch.
 */
export function rememberColour(
  colour: FirstRunColourId,
  storage: Pick<Storage, "getItem" | "setItem"> | null =
    globalThis.localStorage ?? null,
): void {
  writeFirstRun({ ...readFirstRun(storage), colour }, storage);
}

/**
 * Forget that the introduction ever happened.
 *
 * A first run that can only happen once cannot be checked without wiping the
 * install, which means the flow most likely to be broken is the one nobody
 * looks at again. Keeping it replayable is also how the app gets demonstrated
 * without handing somebody your laptop.
 */
export function resetFirstRun(
  storage: Pick<Storage, "removeItem"> | null = globalThis.localStorage ?? null,
): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to do. The introduction simply does not replay.
  }
}
