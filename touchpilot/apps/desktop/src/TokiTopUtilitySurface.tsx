import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";

import {
  CameraIcon,
  GearIcon,
  PowerIcon,
  MarkIcon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
} from "./TokiIcons";
import type { CameraPermissionState, CameraStreamStatus } from "@toki/shared";

import { firstRunColours, findColour, type FirstRunColourId } from "./firstRun";
import type { ShouldHaveChosen } from "./guidanceLabels";
import { labellingBuild } from "./labellingBuild";
import { correctionIsAnswerable, filterLabelChoices } from "./labelChoices";
import type { LabelChoice } from "./labelChoices";
import {
  clampScore,
  describeScore,
  labelScoreMax,
  labelScoreMin,
  scoreFromPointer,
  scoreToAngle,
  stepScore,
} from "./labelScore";

import type { TokiTopStatusModel, TopUtilityMode } from "./topUtility";
import "./TokiTopUtilitySurface.css";

/**
 * The single surface for everything Toki can be told to do.
 *
 * There used to be a second Preferences window holding the account, the API
 * key, diagnostics and updates. It is gone. A settings window that opens
 * somewhere else is a second place to look for the same thing, and on a menu
 * bar app it also means a Dock-less app suddenly owning a floating window.
 *
 * The tabs are ordered by how often they are touched: talking and pausing
 * every session, the account occasionally, setup once.
 */

/** Sign-in and plan. Absent when the build has no service configured. */
export type UtilityAccount = {
  statusText: string;
  planText: string;
  signedIn: boolean;
  busy: boolean;
  /** Only offered to someone who is not already paying. */
  canUpgrade: boolean;
  /** Only offered once there is a subscription to manage. */
  canManage: boolean;
  error: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onUpgrade: () => void;
  onManage: () => void;
  onRefresh: () => void;
};

/**
 * The typing box: a command written instead of spoken.
 *
 * It lives here rather than on the overlay because the overlay is transparent
 * and click-through by design. Focusing it to catch a keystroke would put a
 * keyboard trap across the whole screen; this panel is an ordinary window that
 * already takes focus.
 */
export type UtilityTextCommand = {
  open: boolean;
  draft: string;
  /** Shown under the field. Null while there is nothing wrong. */
  error: string | null;
  onDraftChange: (value: string) => void;
  onSubmit: () => void;
  onDismiss: () => void;
};

/**
 * The creature's colour, changed from the dot that already stands for it.
 *
 * The dot has always meant "Toki is awake". Painting it the creature's own
 * colour costs nothing -- awake is still the lit state and paused is still the
 * dim one -- and it turns a piece of read-only status into the one control
 * where somebody would look for this: the thing on screen that *is* the
 * creature, in miniature.
 */
export type UtilityColour = {
  colour: FirstRunColourId;
  onChoose: (colour: FirstRunColourId) => void;
};

/**
 * The way to pay, where somebody would look for it.
 *
 * The plan lived one window away, behind the gear, on a tab. Anyone who never
 * opened that window never saw that Toki had a paid tier at all.
 */
export type UtilityUpgrade = {
  /**
   * Exactly what the corner says, including while it is working.
   *
   * The surface used to substitute its own "Opening…" whenever `busy` was set,
   * which meant the caller could not say anything more useful about a wait it
   * knew more about than this does -- a service that has to be woken takes the
   * better part of a minute, and "Opening…" for a minute reads as broken.
   */
  label: string;
  busy: boolean;
  /**
   * Null when the label is a fact rather than an offer.
   *
   * Somebody whose subscription was granted rather than bought has nothing to
   * manage: there is no Stripe customer, so there is no billing page. The word
   * "Pro" is still worth saying; a button that answers nothing is not.
   */
  onUpgrade: (() => void) | null;
};

/**
 * Saying whether Toki was right, without leaving the screen it was right about.
 *
 * This lived in the debug window, which meant switching windows after every
 * command to press one button. That is enough friction to stop anybody after a
 * dozen, and the data only exists if somebody keeps pressing -- so the control
 * moved to the one surface that is already open.
 *
 * Null in anything that ships. Developer builds only.
 */
export type UtilityLabelling = {
  note: string;
  /** Where the dial is sitting, nought to a hundred. */
  score: number;
  /** What happened to the last press. Null when nothing has been pressed. */
  status: string | null;
  /**
   * The controls that could have been the answer. Null until they arrive.
   *
   * Null and empty mean different things and are shown differently: the first
   * is the overlay not having replied yet, the second is a screen where the
   * probe collected nothing at all -- which is not a gap in the panel but the
   * most important thing a row can record.
   */
  choices: LabelChoice[] | null;
  /**
   * Whether there is an answer on screen to judge at all.
   *
   * Separate from the choices because "no answer yet" and "no reply yet" look
   * identical from here and are not the same thing. Without it the panel said
   * it was fetching a list for an answer that did not exist, which is the
   * reading somebody gets the first time they drag the dial out of curiosity.
   */
  hasAnswer: boolean;
  /**
   * What the answer being judged was asked for, in the person's own words.
   *
   * On screen because the answer now outlives the request that followed it.
   * Toki takes the next hop by itself the moment a click lands on a target,
   * so by the time somebody reaches the dial the panel above may be talking
   * about something else entirely -- and a judgement filed against the wrong
   * question is the one kind of bad row that cannot be spotted later.
   */
  goal: string | null;
  /** What has been typed to narrow a list of a couple of hundred. */
  choiceQuery: string;
  /** Which control has been picked, or that it was in neither list. */
  correction: ShouldHaveChosen | null;
  onNoteChange: (value: string) => void;
  onScoreChange: (value: number) => void;
  onChoiceQueryChange: (value: string) => void;
  onCorrectionChange: (value: ShouldHaveChosen | null) => void;
  /** Sends the dial, the note and the correction together, as one row. */
  onSubmit: (score: number) => void;
};

/** The things configured once and then forgotten. */
export type UtilitySetup = {
  keyStatusText: string;
  keyStored: boolean;
  keyDraft: string;
  keyBusy: boolean;
  keyError: string | null;
  onKeyDraftChange: (value: string) => void;
  onSaveKey: () => void;
  onClearKey: () => void;

  diagnosticsEnabled: boolean;
  screenCapturesEnabled: boolean;
  onDiagnosticsToggle: () => void;
  onScreenCapturesToggle: () => void;

  /**
   * Paths to a local Whisper build, for transcribing without an API key.
   *
   * Typed rather than searched for. An app launched from Finder inherits no
   * shell environment, so an environment variable is absent for every ordinary
   * user; and hunting for a binary on disk is how a writable directory turns
   * into code running inside Toki's screen-recording grant.
   */
  whisperBinary: string;
  whisperModel: string;
  whisperStatusText: string;
  whisperError: string | null;
  onWhisperBinaryChange: (value: string) => void;
  onWhisperModelChange: (value: string) => void;
  onSaveWhisper: () => void;

  updateText: string;
  updateBusy: boolean;
  canInstallUpdate: boolean;
  onCheckUpdates: () => void;
  onInstallUpdate: () => void;
};

export function TokiTopUtilitySurface({
  mode,
  status,
  isPaused,
  isBusy,
  voiceActive,
  voiceLabel,
  voiceMessage,
  cameraGesturesEnabled,
  cameraStatus,
  cameraPermission,
  cameraError,
  idleStatusText,
  textCommand,
  upgrade,
  creatureColour,
  labelling,
  onVoicePressStart,
  onVoicePressEnd,
  onRefreshCapture,
  onPauseToggle,
  onCameraGesturesToggle,
  onRevealTarget,
  onStartDrag,
  onExpand,
  onQuit,
  onOpenSettings,
}: {
  mode: Exclude<TopUtilityMode, "hidden">;
  status: TokiTopStatusModel | null;
  isPaused: boolean;
  isBusy: boolean;
  voiceActive: boolean;
  voiceLabel: string;
  voiceMessage: string;
  cameraGesturesEnabled: boolean;
  cameraStatus: CameraStreamStatus;
  cameraPermission: CameraPermissionState;
  cameraError: string | null;
  idleStatusText: string;
  /** The typing box. Closed unless somebody asked for it. */
  textCommand: UtilityTextCommand;
  /** Null only when there is no service at all to buy anything from. */
  upgrade: UtilityUpgrade | null;
  /** The creature's colour, and how to change it. */
  creatureColour: UtilityColour;
  /** Null in anything that ships. */
  labelling: UtilityLabelling | null;
  onVoicePressStart: () => void;
  onVoicePressEnd: () => void;
  onRefreshCapture: () => void;
  onPauseToggle: () => void;
  onCameraGesturesToggle: () => void;
  onRevealTarget: () => void;
  /** Opens the settings window, where everything configured once now lives. */
  onOpenSettings: () => void;
  onStartDrag: () => void;
  /** Clicking the peek bar opens the panel, and makes its window key so the
   *  next click lands on a control rather than on activating the window. */
  onExpand: () => void;
  /** Ends Toki. The menu bar has always had this; the panel had no way to it. */
  onQuit: () => void;
}) {
  const expanded = mode === "expanded";
  const shellRef = useRef<HTMLElement | null>(null);
  const [colourOpen, setColourOpen] = useState(false);

  // A panel that collapses while its swatches are open would reopen showing
  // them, over whatever the person went back to doing.
  useEffect(() => {
    if (!expanded) {
      setColourOpen(false);
    }
  }, [expanded]);

  const chosen = findColour(creatureColour.colour);

  // How far the camera housing reaches down over this panel.
  //
  // The panel deliberately starts at the very top of the display so its black
  // meets the housing's and the two read as one shape. The cost is that its
  // first rows would be behind the camera, so the content is inset by exactly
  // the housing's height. Asked for rather than assumed: it differs by model,
  // and an external display has none, where this is zero and nothing moves.
  const [notchInset, setNotchInset] = useState(0);
  useEffect(() => {
    void invoke<number>("top_utility_notch_inset")
      .then((value) => {
        if (Number.isFinite(value) && value >= 0) {
          setNotchInset(value);
        }
      })
      .catch(() => undefined);
  }, []);

  useFittedHeight(
    shellRef,
    expanded,
    status?.mode,
    isPaused,
    cameraGesturesEnabled,
    textCommand.open,
    textCommand.error,
    colourOpen,
    labelling != null,
    labelling?.status,
    // The picker appears and disappears with the dial crossing the midpoint,
    // and the list's length changes as it is filtered. Both change the panel's
    // height, so both have to be here or the notch clips what it is showing.
    labelling == null ? false : correctionIsAnswerable(labelling.score),
    labelling?.choices?.length ?? -1,
    labelling?.choiceQuery,
  );

  const visibleStatus =
    status ??
    ({
      mode: isPaused ? "paused" : "ready",
      label: isPaused ? "Toki paused" : "Toki",
      message: idleStatusText,
    } satisfies TokiTopStatusModel);

  const cameraControlMessage = getCameraControlMessage({
    enabled: cameraGesturesEnabled,
    status: cameraStatus,
    permission: cameraPermission,
    error: cameraError,
  });

  return (
    <section
      ref={shellRef}
      className="toki-top-utility"
      style={{ "--notch-inset": `${notchInset}px` } as React.CSSProperties}
      data-mode={mode}
      data-status={visibleStatus.mode}
      aria-label="Toki controls"
      onClick={expanded ? undefined : onExpand}
    >
      <header
        className="toki-top-utility__header"
        onPointerDown={(event) => {
          const target = event.target;
          if (
            expanded &&
            event.button === 0 &&
            target instanceof HTMLElement &&
            !target.closest("button")
          ) {
            onStartDrag();
          }
        }}
      >
        <span className="toki-top-utility__identity" aria-hidden="true">
          <MarkIcon />
        </span>
        <span className="toki-top-utility__status-copy" aria-live="polite">
          <strong>{visibleStatus.label}</strong>
          <small>{visibleStatus.message}</small>
        </span>
        <span className="toki-top-utility__window-actions">
          {expanded && upgrade != null && (
            /*
              Next to Quit, because that is the corner people already look at,
              and because it is the only spot on this panel that is present in
              every mode. It is a button and reads as one: nothing about the
              plan changes until Stripe is open in a browser.
            */
            upgrade.onUpgrade == null ? (
              <span className="toki-top-utility__upgrade" data-static="true">
                {upgrade.label}
              </span>
            ) : (
              <button
                type="button"
                className="toki-top-utility__upgrade"
                onClick={upgrade.onUpgrade}
                disabled={upgrade.busy}
              >
                {upgrade.label}
              </button>
            )
          )}
          {expanded ? (
            <button
              type="button"
              className="toki-top-utility__activity"
              style={{ "--dot": chosen.hex } as React.CSSProperties}
              data-paused={isPaused}
              aria-haspopup="true"
              aria-expanded={colourOpen}
              aria-label={`Toki is ${isPaused ? "paused" : "active"}. Colour: ${chosen.label}. Change it.`}
              onClick={() => setColourOpen((open) => !open)}
            />
          ) : (
            <span
              className="toki-top-utility__activity"
              style={{ "--dot": chosen.hex } as React.CSSProperties}
              data-paused={isPaused}
              role="img"
              aria-label={isPaused ? "Paused" : "Active"}
            />
          )}
          {expanded && (
            <button type="button" onClick={onQuit} aria-label="Quit Toki">
              <PowerIcon />
            </button>
          )}
        </span>
      </header>

      {expanded && visibleStatus.mode === "confirming" ? (
        <div className="toki-top-utility__expanded">
          <div className="toki-top-utility__reveal-panel">
            <p>
              Review the warning above. Toki will only reveal the guidance
              marker; it will not click or change anything.
            </p>
            <button type="button" onClick={onRevealTarget} autoFocus>
              Show target
            </button>
          </div>
        </div>
      ) : expanded ? (
        <div className="toki-top-utility__expanded">
          {colourOpen && (
            /*
              A row in the panel rather than a menu floating out of it.
              
              The window is sized to exactly what is inside it, so anything
              positioned outside the flow is clipped by the window's own edge --
              a dropdown hanging below the header would simply not be there.
              Laid out as a row, the panel grows to hold it.
            */
            <div
              className="toki-colour-choices"
              role="radiogroup"
              aria-label="Toki's colour"
            >
              {firstRunColours.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={option.id === creatureColour.colour}
                  data-selected={option.id === creatureColour.colour}
                  aria-label={option.label}
                  title={option.label}
                  style={{ "--dot": option.hex } as React.CSSProperties}
                  onClick={() => {
                    creatureColour.onChoose(option.id);
                    // Closed on choosing. The creature changes in the notch as
                    // it is pressed, so the row has said everything it can.
                    setColourOpen(false);
                  }}
                />
              ))}
            </div>
          )}
          {textCommand.open && <TextCommandField command={textCommand} />}
          <button
            className="toki-talk"
            type="button"
            data-active={voiceActive}
            onPointerDown={(event) => {
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              onVoicePressStart();
            }}
            onPointerUp={(event) => {
              event.preventDefault();
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
              onVoicePressEnd();
            }}
            onPointerCancel={onVoicePressEnd}
            onKeyDown={(event) => {
              if (!event.repeat && (event.key === " " || event.key === "Enter")) {
                event.preventDefault();
                onVoicePressStart();
              }
            }}
            onKeyUp={(event) => {
              if (event.key === " " || event.key === "Enter") {
                event.preventDefault();
                onVoicePressEnd();
              }
            }}
          >
            <span className="toki-talk__meter" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span>
              <strong>{voiceLabel}</strong>
              <small>{voiceMessage}</small>
            </span>
          </button>

          {labellingBuild && labelling != null && (
            /*
              Under the talk button, where the answer it is judging already is.
              Two words and a sentence: the words are the measurement and the
              sentence is what catches the case the words cannot -- a control
              that was never collected has no id to point at.
            */
            <form
              className="toki-labelling"
              /*
                Dimmed, not hidden, when there is no answer to judge.
                Hidden would make the panel jump every time guidance settled,
                and an enabled dial over nothing lets somebody set a score and
                write a note before finding out there was nothing to attach
                them to -- which is how the first real attempt at this went.
              */
              data-idle={!labelling.hasAnswer}
              onSubmit={(event) => {
                event.preventDefault();
                if (!labelling.hasAnswer) {
                  return;
                }
                labelling.onSubmit(labelling.score);
              }}
            >
              <ScoreDial
                score={labelling.score}
                onChange={labelling.onScoreChange}
                disabled={!labelling.hasAnswer}
              />
              {/*
                Outside the circle, not in it. At this size a number in the
                middle is crossed by the needle and unreadable, and the dial is
                not big enough to hold both.
              */}
              <span className="toki-score-dial-readout" aria-hidden="true">
                {clampScore(labelling.score)}%
              </span>
              <input
                type="text"
                value={labelling.note}
                placeholder="What should it have done?"
                aria-label="A note about this answer"
                spellCheck={false}
                autoComplete="off"
                disabled={!labelling.hasAnswer}
                onChange={(event) => labelling.onNoteChange(event.target.value)}
              />
              {/*
                One button, not two. The dial already carries the judgement, so
                a pair of them would ask the same question twice and leave the
                row's score and its button able to disagree.
              */}
              <button
                type="submit"
                className="toki-labelling-submit"
                disabled={!labelling.hasAnswer}
              >
                submit
              </button>
              {labelling.hasAnswer && labelling.goal != null && (
                <small className="toki-labelling-subject">
                  Judging: “{labelling.goal}”
                </small>
              )}
              {labelling.status != null && <small>{labelling.status}</small>}
              {!labelling.hasAnswer ? (
                <small>Nothing to judge yet. Ask Toki something.</small>
              ) : (
                correctionIsAnswerable(labelling.score) && (
                  <CorrectionPicker labelling={labelling} />
                )
              )}
            </form>
          )}

          <div className="toki-actions">
            <IconButton
              label={cameraGesturesEnabled ? "Turn gestures off" : "Turn gestures on"}
              detail={cameraControlMessage}
              on={cameraGesturesEnabled}
              onClick={onCameraGesturesToggle}
            >
              <CameraIcon />
            </IconButton>
            <IconButton
              label={isPaused ? "Resume" : "Pause"}
              on={!isPaused}
              onClick={onPauseToggle}
            >
              {isPaused ? <PlayIcon /> : <PauseIcon />}
            </IconButton>
            <IconButton
              label={isBusy ? "Updating the screen" : "Update screen"}
              onClick={onRefreshCapture}
              disabled={isBusy}
            >
              <RefreshIcon />
            </IconButton>
            <span className="toki-actions__spacer" />
            <IconButton label="Settings" onClick={onOpenSettings}>
              <GearIcon />
            </IconButton>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/**
 * A command typed rather than spoken.
 *
 * Enter sends and Escape closes, because those are the two things a text field
 * that appeared over somebody's work has to answer for. Focused on open --
 * whoever double-tapped is already typing, and a field they have to click first
 * would eat the first few words.
 */
function TextCommandField({ command }: { command: UtilityTextCommand }) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <form
      className="toki-text-command"
      onSubmit={(event) => {
        event.preventDefault();
        command.onSubmit();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        value={command.draft}
        placeholder="Type what you want Toki to do"
        aria-label="Type a command for Toki"
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => command.onDraftChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            command.onDismiss();
          }
        }}
      />
      <button type="submit">Send</button>
      {command.error != null && <small role="alert">{command.error}</small>}
    </form>
  );
}

/**
 * Keep the window exactly as tall as what is inside it.
 *
 * Each tab needs a different amount of room, and a window fixed at the tallest
 * leaves the shortest sitting above a slab of empty black. Measuring is the
 * only honest way to know: the content is text at the system font size, so its
 * height depends on wrapping, on the user's display, and on how long a status
 * message happens to be.
 *
 * `useLayoutEffect` rather than `useEffect` -- the measurement has to happen
 * before the frame is shown, or the panel is briefly the wrong size on every
 * tab change and visibly jumps.
 */
function useFittedHeight(
  ref: React.RefObject<HTMLElement | null>,
  expanded: boolean,
  ...whenTheseChange: unknown[]
) {
  const lastSent = useRef(0);

  useLayoutEffect(() => {
    if (!expanded) {
      return;
    }

    const element = ref.current;
    if (element == null) {
      return;
    }

    /*
     * Forget what was last sent, because the window no longer matches it.
     *
     * Opening the panel resizes its window to the fixed expanded height before
     * any of this runs. The measurement below then skips sending anything when
     * the content happens to be the height it was the last time the panel was
     * open -- which, on the second and every later open, it usually is. So the
     * window kept the small starting height while the content was taller, and
     * the bottom of the panel was cut off at the window edge.
     *
     * Only ever costs one extra message, and only when something changed that
     * could alter the height anyway.
     */
    lastSent.current = 0;

    const send = () => {
      /*
       * The panel measures itself, not the sum of its children.
       *
       * It used to add up the children, from a time when the shell was
       * `inset: 0` and filled its window so could not be asked. The shell now
       * has `bottom: auto`, so its own box is exactly its content -- and the
       * sum was quietly short by every gap between the children, every
       * margin, and the shell's own padding. Small when the panel was a row
       * of buttons, and about eighty points once a list of controls appeared
       * below them: enough that the list rendered outside the window, where
       * it could not be scrolled or even reached, and moving towards it left
       * the panel and collapsed it.
       *
       * The sum is kept as a floor, for the case where the shell is given a
       * fixed height again and stops reporting what it needs.
       */
      const own = element.getBoundingClientRect().height;
      const summed = Array.from(element.children).reduce(
        (total, child) => total + child.getBoundingClientRect().height,
        0,
      );
      const height = Math.ceil(Math.max(own, summed)) + 1;

      // A pixel of jitter between measurements is normal on a fractional
      // display scale. Resizing on it would leave the window trembling.
      if (height > 0 && Math.abs(height - lastSent.current) > 2) {
        lastSent.current = height;
        void invoke("set_top_utility_height", { height }).catch(() => undefined);
        /*
         * Told to the overlay as well as to the window system.
         *
         * The overlay decides whether the pointer has left the panel, and it
         * had no way to know how tall the panel was -- so it assumed, and
         * collapsed the panel while somebody's cursor was plainly inside it,
         * on the row they were reaching for.
         */
        void emitTo("overlay", "toki://top-utility-height", { height }).catch(
          () => undefined,
        );
      }
    };

    send();

    // Content can change height without a tab change: a status message
    // arrives, an error appears, the plan finishes loading.
    const observer = new ResizeObserver(send);

    const watch = () => {
      observer.disconnect();
      observer.observe(element);
      for (const child of Array.from(element.children)) {
        observer.observe(child);
      }
      send();
    };

    watch();

    /*
     * Re-observed whenever the tree changes, not once at the start.
     *
     * A size observer only reports on the elements it was handed. React swaps
     * the panel's body for a different element between modes, and sections
     * appear inside it that were not there when this ran -- so the observer
     * was left watching nodes that had been detached, and a block added below
     * everything else resized nothing anybody was listening to. The panel then
     * kept the height it had before the block existed and cut it off at the
     * window edge, which is exactly what it looked like.
     */
    const added = new MutationObserver(watch);
    added.observe(element, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      added.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expanded, ...whenTheseChange]);
}

/**
 * A round icon button.
 *
 * `on` inverts it rather than tinting it. With no colour available, filled
 * versus hollow is the whole vocabulary for "this is currently doing
 * something", so it has to be unmistakable.
 *
 * The label is the accessible name and the tooltip both: at this size there is
 * no room for text, and an icon nobody can name is a guess.
 */
function IconButton({
  label,
  detail,
  on,
  onClick,
  disabled,
  children,
}: {
  label: string;
  detail?: string;
  on?: boolean;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      className="toki-icon-button"
      type="button"
      aria-label={label}
      aria-pressed={on}
      title={detail ? `${label} — ${detail}` : label}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

function getCameraControlMessage({
  enabled,
  status,
  permission,
  error,
}: {
  enabled: boolean;
  status: CameraStreamStatus;
  permission: CameraPermissionState;
  error: string | null;
}): string {
  if (!enabled || status === "disabled") {
    return "Camera is off. No hand frames are processed.";
  }

  if (status === "requesting_permission" || permission === "prompt") {
    return "Approve the macOS camera prompt to continue.";
  }

  if (status === "permission_denied" || permission === "denied") {
    return "Camera access is blocked in macOS System Settings.";
  }

  if (status === "no_camera") {
    return "No available camera was found.";
  }

  if (status === "error") {
    return error ?? "Camera + gestures could not start.";
  }

  if (status === "active") {
    return "On-device tracking active. Hold two fists for 2s to turn off.";
  }

  return "Preparing local hand tracking…";
}

/**
 * How right an answer was, as a circle with a line in it.
 *
 * A bar would have been the obvious control and does not fit: the panel is a
 * notch, and a slider short enough to live in it is harder to aim than the two
 * buttons it replaces. A dial takes the width of its own height and still
 * reads as an amount at a glance.
 *
 * Three ways in, because the one that suits a quick judgement is not the one
 * that suits a careful one: drag it, scroll it, or focus it and use the arrow
 * keys. It is a real slider to anything assistive -- role, orientation, and
 * the value in words rather than as a bare number.
 *
 * The drag listens on the window rather than the dial so the pointer can leave
 * the circle and keep steering. On a control this small, a drag that dies the
 * moment it crosses the edge is a drag that cannot reach the ends.
 */
function ScoreDial({
  score,
  onChange,
  disabled = false,
}: {
  score: number;
  onChange: (value: number) => void;
  /** Nothing to judge, so the dial reads rather than steers. */
  disabled?: boolean;
}) {
  const dialRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const value = clampScore(score);
  const angle = scoreToAngle(value);

  function scoreAt(clientX: number, clientY: number): number | null {
    const box = dialRef.current?.getBoundingClientRect();

    if (box == null) {
      return null;
    }

    return scoreFromPointer(
      clientX - (box.left + box.width / 2),
      clientY - (box.top + box.height / 2),
    );
  }

  useEffect(() => {
    if (!dragging) {
      return;
    }

    function move(event: PointerEvent) {
      const next = scoreAt(event.clientX, event.clientY);

      if (next != null) {
        onChange(next);
      }
    }

    function stop() {
      setDragging(false);
    }

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);

    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [dragging, onChange]);

  return (
    <div
      ref={dialRef}
      className="toki-score-dial"
      role="slider"
      // Out of the tab order and announced as unavailable when there is
      // nothing to judge, so it is not only the colour that says so.
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      data-disabled={disabled || undefined}
      aria-label="How right this answer was"
      aria-orientation="horizontal"
      aria-valuemin={labelScoreMin}
      aria-valuemax={labelScoreMax}
      aria-valuenow={value}
      aria-valuetext={`${value} per cent, ${describeScore(value)}`}
      data-dragging={dragging ? "" : undefined}
      onPointerDown={(event) => {
        if (disabled) {
          return;
        }

        event.preventDefault();
        setDragging(true);

        const next = scoreAt(event.clientX, event.clientY);

        if (next != null) {
          onChange(next);
        }
      }}
      onWheel={(event) => {
        if (disabled) {
          return;
        }

        onChange(stepScore(value, event.deltaY > 0 ? -1 : 1));
      }}
      onKeyDown={(event) => {
        if (disabled) {
          return;
        }

        if (event.key === "ArrowRight" || event.key === "ArrowUp") {
          event.preventDefault();
          onChange(stepScore(value, 1));
        } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
          event.preventDefault();
          onChange(stepScore(value, -1));
        } else if (event.key === "Home") {
          event.preventDefault();
          onChange(labelScoreMin);
        } else if (event.key === "End") {
          event.preventDefault();
          onChange(labelScoreMax);
        }
      }}
      title={`${value}% — ${describeScore(value)}`}
      style={
        {
          "--dial-fill": `${(value / labelScoreMax) * 0.5}turn`,
        } as CSSProperties
      }
    >
      <span
        className="toki-score-dial-needle"
        style={{ transform: `rotate(${angle}deg)` }}
      />
    </div>
  );
}

/**
 * Naming the control that should have won, from the panel.
 *
 * This is the half of a judgement that only ever existed in the debug window.
 * The panel could say how wrong an answer was and write a sentence about it,
 * and could not say which control was right -- so every row made here came out
 * with no correction on it, which read as nobody bothering and was actually
 * the surface being unable to record one. Four rows went that way.
 *
 * Shown only while the dial says the answer was wrong, because above the
 * midpoint the row already records what Toki chose as broadly right and a
 * correction naming something else contradicts it.
 *
 * It is a picker and not a second submit. Whatever is chosen here rides out
 * with the score and the note on the one press, which is what keeps the row
 * singular: a correction arriving afterwards would have to be a superseding
 * row, and a superseding row has to carry a score, and the only score it could
 * honestly carry is the bottom of the dial.
 */
function CorrectionPicker({ labelling }: { labelling: UtilityLabelling }) {
  const { choices, choiceQuery, correction } = labelling;
  const matching =
    choices == null ? [] : filterLabelChoices(choices, choiceQuery);
  const notOffered = correction?.kind === "not-offered";

  function pick(next: ShouldHaveChosen) {
    // Pressing the chosen one again un-chooses it. Without that, a misclick in
    // a list of two hundred is unfixable without abandoning the whole row.
    const same =
      next.kind === "not-offered"
        ? notOffered
        : correction?.kind === "candidate" &&
          correction.candidateId === next.candidateId;

    labelling.onCorrectionChange(same ? null : next);
  }

  return (
    <div className="toki-labelling-pick">
      <p>Which one should it have pointed at?</p>

      {choices == null ? (
        <small>Fetching what it had to choose from…</small>
      ) : choices.length === 0 ? (
        /*
          Not a gap in the panel. A screen where the walk and the text pass
          between them collected nothing is the strongest row this file can
          hold, because no model can pick a control that was never found.
        */
        <small>
          It collected nothing on this screen, so there is nothing to pick.
        </small>
      ) : (
        <>
          {/*
            A filter rather than a scroll, because the pool runs past two
            hundred on a rich page and scrolling that in a notch is how
            somebody ends up pressing "neither" about a control that was
            found -- the one answer that cannot be checked afterwards.
          */}
          <input
            type="text"
            className="toki-labelling-filter"
            value={choiceQuery}
            placeholder={`Filter ${choices.length} controls`}
            aria-label="Filter the controls"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) =>
              labelling.onChoiceQueryChange(event.target.value)
            }
          />
          {matching.length === 0 ? (
            <small>Nothing matches that.</small>
          ) : (
            <ul className="toki-labelling-choices">
              {matching.map((choice) => (
                <li key={choice.id}>
                  <button
                    type="button"
                    aria-pressed={
                      correction?.kind === "candidate" &&
                      correction.candidateId === choice.id
                    }
                    onClick={() =>
                      pick({ kind: "candidate", candidateId: choice.id })
                    }
                  >
                    <strong>{choice.label || "(no name)"}</strong>
                    {/*
                      Whether the model was given it. The difference between a
                      model that chose badly and a budget that threw the answer
                      away before the model saw it, which need opposite fixes.
                    */}
                    <span>
                      {choice.sent ? "was sent" : "found, not sent"} ·{" "}
                      {choice.role}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {/*
        Outside the list and always available, including when the list is
        empty. It is a different claim from "none of these": it says the
        control was never collected, which blames the probe rather than the
        ranking, and it is the more important of the two failures.
      */}
      <button
        type="button"
        className="toki-labelling-neither"
        aria-pressed={notOffered}
        onClick={() => pick({ kind: "not-offered" })}
      >
        it was in neither list
      </button>
    </div>
  );
}
