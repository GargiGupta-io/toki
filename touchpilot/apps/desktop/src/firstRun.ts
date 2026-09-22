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
 * A sunset: apricot, coral, mauve, plum.
 *
 * Warm hues rather than the primaries this started with. The original set was
 * a pure blue, a pure green and a pure rose -- right for a mark meant to be
 * noticed once, wrong for a creature that is always there. The rose was worse
 * than loud: red is what this interface uses to mean something failed, so a
 * rose creature made every card it drew read as an error.
 *
 * Taken from a photograph, and two of its five swatches could not be used as
 * they were, which is worth recording rather than quietly fixing.
 *
 * Its mauve and its plum both measure 0.15 saturation -- nearly grey. Grey is
 * what this interface uses for paused, so a creature wearing either would have
 * been reporting a state it was not in. Their hues are kept (332 and 312) and
 * given enough colour to be colours. Its cream sits at 0.89 lightness, past
 * the point where a creature disappears into a white document; apricot covers
 * that warm-light end of the palette instead.
 *
 * The coral is nudged from hue 16 to 30, and the mauve from 332 to 322, for
 * the reason the old rose was dropped: this interface says "something failed"
 * in red, and a warm creature is that red's neighbour. At the photograph's own
 * hues the coral's listening tone landed 15 degrees from the failure colour,
 * which is not a distance anybody reads at a glance. Moved, it is 29.
 *
 * That gap is still narrower than a blue creature enjoyed, and the honest
 * consequence is that with a warm palette a failure is told apart by the card
 * and the creature's shape rather than by hue alone. It is a real cost of
 * choosing a sunset, not something worth hiding in a colour table.
 *
 * An earlier attempt at softening went too far the other way -- chalky pastels
 * at 0.42-0.55 saturation washed out against a dark window and read as
 * switched off rather than resting. These sit at 0.52-0.89, measured against
 * the blue the creature is drawn in (#2A9BFF, saturation 1.00, lightness
 * 0.58).
 *
 * Apricot is first and is the default.
 */
export const firstRunColours = Object.freeze([
  { id: "apricot", label: "Apricot", hex: "#F7BC78" },
  { id: "coral", label: "Coral", hex: "#F4A85D" },
  { id: "mauve", label: "Mauve", hex: "#E891C8" },
  { id: "plum", label: "Plum", hex: "#D06CBC" },
] as const);

export type FirstRunColourId = (typeof firstRunColours)[number]["id"];

export const defaultColourId: FirstRunColourId = "apricot";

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
