import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Where the notch panel is allowed to put itself.
 *
 * The panel hangs from the top of the display, which on a MacBook means it
 * shares that edge with the camera housing. It was positioned at the monitor's
 * own origin, so on this machine -- where the safe area starts 32 points down --
 * the housing physically covered the panel's first row: the status icon, the
 * title, and the beginning of the message were behind the camera.
 *
 * Nothing here can prove what a screen looks like. What it can hold is the
 * decision: the offset is read from the system, and it is not a constant.
 */

const scriptsDirectory = path.dirname(fileURLToPath(import.meta.url));
const libPath = path.join(
  scriptsDirectory,
  "..",
  "apps",
  "desktop",
  "src-tauri",
  "src",
  "lib.rs",
);

const source = readFileSync(libPath, "utf8");

function sliceRustFunction(name) {
  const start = source.indexOf(`fn ${name}`);
  assert.notEqual(start, -1, `${name} must exist in lib.rs`);
  const end = source.indexOf("\n}", start);
  assert.notEqual(end, -1, `${name} must be a closed function`);
  return source.slice(start, end);
}

test("the panel meets the camera housing instead of dodging it", () => {
  const placement = sliceRustFunction("position_top_utility");

  // Flush with the top edge, so the panel's black and the housing's black are
  // one shape. Pushing the window down by the inset cleared the housing and
  // left a strip of desktop between them -- a separate slab floating below the
  // notch, which is the seam the design exists to avoid.
  assert.match(placement, /#\[cfg\(target_os = "macos"\)\]\s*\n\s*let top_gap = 0;/u);

  // Clearing it is the content's job, and the measurement still has to reach
  // the stylesheet for that to be possible.
  const source = readFileSync(libPath, "utf8");
  assert.match(source, /fn top_utility_notch_inset/u);
  assert.match(source, /top_utility_notch_inset,/u, "the command must be registered");

  const css = readFileSync(
    path.join(scriptsDirectory, "..", "apps", "desktop", "src", "TokiTopUtilitySurface.css"),
    "utf8",
  );
  assert.match(css, /var\(--notch-inset, 0px\)/u);
});

test("the inset is measured, never assumed", () => {
  const inset = sliceRustFunction("macos_top_inset");

  // Notch height differs across models and an external display has none, so a
  // literal would be wrong on most machines that are not the author's.
  assert.match(inset, /safeAreaInsets/u);
  // The window's own screen, so an external monitor is not given the laptop's
  // notch.
  assert.match(inset, /c"screen"/u);
  // safeAreaInsets arrived in macOS 12; older systems must return zero rather
  // than trap on an unrecognised selector.
  assert.match(inset, /respondsToSelector:/u);
  // A wild reading would shove the panel down the screen, which is worse than
  // the bug being fixed.
  assert.match(inset, /contains\(&insets\.top\)/u);
});

const appSource = readFileSync(
  path.join(scriptsDirectory, "..", "apps", "desktop", "src", "App.tsx"),
  "utf8",
);

/**
 * The panel closing itself.
 *
 * It hangs over whatever someone is working on, so leaving it open until it is
 * dismissed made every glance cost a dismissal. Collapsing is only safe while
 * nothing is mid-flight, and "nothing is happening" is not the same question as
 * "nobody has moved the mouse".
 */
test("an idle panel collapses, and a busy one does not", () => {
  const idle = appSource.slice(
    appSource.indexOf("const idleHoldRef = useRef(false);"),
    appSource.indexOf("  return (\n    <main", appSource.indexOf("const idleHoldRef")),
  );
  assert.notEqual(idle.length, 0, "the idle collapse must exist");

  // Each of these is a case where disappearing destroys something: a recording
  // in progress, a request already sent, and a warning that must be
  // acknowledged before Toki will reveal a target.
  for (const hold of ["voiceActive", "isRefreshingCapture", '"confirming"']) {
    assert.ok(idle.includes(hold), `${hold} must hold the panel open`);
  }

  // Reading is indistinguishable from inactivity.
  assert.ok(idle.includes("pointerOverPanel"));

  // Re-checked when the timer fires, not when it was armed: a recording started
  // after arming must still stop the collapse.
  assert.match(idle, /if \(idleHoldRef\.current\) \{\s*\n\s*arm\(\);/u);

  // The same passive state Escape produces, so it stays reachable without going
  // back to the menu bar.
  assert.match(idle, /collapseTopUtility\(\)/u);

  // Listeners are removed with the same reference they were added with,
  // otherwise every re-render leaks one.
  assert.match(idle, /window\.removeEventListener\(event, arm\)/u);
});

/**
 * The peek bar has to be visible, and clicking it has to be enough.
 *
 * Two failures met here. The window is a fixed height and the content is inset
 * to clear the camera housing, so the inset came out of the bottom -- 58 points
 * of window holding 58 points of content plus a 32 point inset left a sliver.
 * And the bar refused pointer events, so the panel could only be opened by
 * hovering, which never made its window key; macOS then spent the first click
 * on activating it, and every control appeared to need a double tap.
 */
test("the window grows by the inset instead of losing content to it", () => {
  const modes = source.slice(
    source.indexOf("fn apply_top_utility_mode"),
    source.indexOf("fn set_top_utility_height"),
  );
  assert.notEqual(modes.length, 0);

  // The peek is a fixed height and never measures itself, so the housing has
  // to be added to its window or the bar loses that much off the bottom.
  assert.match(modes, /TOP_UTILITY_PEEK_HEIGHT \+ notch/u);

  // The expanded panel is the opposite case: it measures its own children and
  // asks for a height, and that measurement runs over a header whose top
  // padding already carries the inset. Adding it again made the window taller
  // than its contents by exactly the notch, which showed as dead black space
  // under the buttons.
  assert.doesNotMatch(modes, /TOP_UTILITY_EXPANDED_HEIGHT \+ notch/u);

  // And the panel is sized to its content rather than to its window, so a
  // window that is briefly too tall cannot paint black below the buttons at
  // all.
  const css = readFileSync(
    path.join(scriptsDirectory, "..", "apps", "desktop", "src", "TokiTopUtilitySurface.css"),
    "utf8",
  );
  assert.match(css, /inset: 0 var\(--shoulder\) auto/u);
});

test("the peek bar can be clicked, and opening focuses the window", () => {
  const modes = source.slice(
    source.indexOf('        "peek" => {'),
    source.indexOf('        "expanded" => {'),
  );
  // Passing clicks through means the bar cannot be the thing you click.
  assert.match(modes, /set_ignore_cursor_events\(false\)/u);

  const css = readFileSync(
    path.join(scriptsDirectory, "..", "apps", "desktop", "src", "TokiTopUtilitySurface.css"),
    "utf8",
  );
  const peek = css.slice(css.indexOf('.toki-top-utility[data-mode="peek"]'));
  assert.doesNotMatch(peek.slice(0, 200), /pointer-events: none/u);

  // Key on open, or the next click is spent activating the window.
  assert.match(appSource, /onExpand=\{\(\) => \{[\s\S]{0,200}?focus: true/u);
});

/**
 * Leaving.
 *
 * Toki has no Dock icon, so before this the only way out was to find its menu
 * bar icon and open the menu. The panel is where everything else is done, and
 * an app holding camera, microphone, and screen recording permission should be
 * easy to stop rather than easy to lose track of.
 */
test("the panel can quit Toki, and quitting really exits", () => {
  const surface = readFileSync(
    path.join(scriptsDirectory, "..", "apps", "desktop", "src", "TokiTopUtilitySurface.tsx"),
    "utf8",
  );

  // Both the power button and the close control end it. The close control used
  // to collapse, which is still reachable by Escape, by clicking away, and by
  // the idle timer -- so nothing was lost by giving it the more useful job.
  // One quit control, in the corner, and it is the power glyph rather than a
  // close cross -- a cross reads as "dismiss this panel", which is what it used
  // to do and is now three other gestures.
  assert.match(surface, /onClick=\{onQuit\} aria-label="Quit Toki"[\s\S]{0,60}<PowerIcon/u);
  assert.equal(
    (surface.match(/onQuit\}/gu) ?? []).length,
    1,
    "two ways to quit from one panel is one too many",
  );

  const css = readFileSync(
    path.join(scriptsDirectory, "..", "apps", "desktop", "src", "TokiTopUtilitySurface.css"),
    "utf8",
  );
  const corner = css.slice(css.indexOf(".toki-top-utility__window-actions button"));
  // Bare at rest: no resting fill, so the most emphatic control in the panel
  // does not sit there wearing the same circle as the least.
  assert.match(corner.slice(0, 400), /background: transparent/u);
  // The one colour in a monochrome interface, spent on the one irreversible
  // action, and only while the pointer is on it.
  assert.match(corner, /:hover[\s\S]{0,200}#ff5f57/u);
  // The glyph lights; nothing is drawn around it. A ring or a filled disc makes
  // hovering read as a button appearing rather than a control responding.
  assert.match(corner, /drop-shadow\(0 0 7px rgba\(255, 95, 87/u);
  const hover = corner.slice(corner.indexOf(":hover"), corner.indexOf(":hover") + 500);
  assert.doesNotMatch(hover, /0 0 0 1px|background: rgba\(255/u);
  assert.match(appSource, /invoke\("quit_toki"\)/u);

  // Exits rather than hides. Something with these permissions that keeps
  // running after being told to stop is the behaviour that makes an app like
  // this hard to trust.
  const command = source.slice(
    source.indexOf("fn quit_toki"),
    source.indexOf("\n}", source.indexOf("fn quit_toki")),
  );
  assert.match(command, /app\.exit\(0\)/u);
  assert.doesNotMatch(command, /hide\(\)/u);
  assert.match(source, /quit_toki,/u, "the command must be registered");
});

test("collapsing is still reachable without the close button", () => {
  // Escape, losing focus, and the idle timer. If these ever go, the panel can
  // only be dismissed by quitting the application.
  assert.ok(
    (appSource.match(/collapseTopUtility\(\)/gu) ?? []).length >= 3,
    "at least three ways to collapse must remain",
  );
});

test("every route into the expanded panel makes its window key", () => {
  // macOS gives the first click on a window that is not key to activating it,
  // not to the control under the pointer. A panel opened without focus makes
  // every button appear to need two presses -- including quit.
  //
  // The hover reveal is the route that actually fires in practice: its dwell is
  // short enough that the panel is open before any click arrives, so the
  // click-to-open handler never runs and cannot be relied on to focus.
  const requests = appSource.match(/requestTopUtilityMode\("expanded"[^)]*\)/gu) ?? [];
  assert.ok(requests.length >= 3, "expected several ways to open the panel");

  for (const request of requests) {
    assert.match(
      request,
      /focus: true/u,
      `opening the panel without focus costs the next click: ${request}`,
    );
  }
});

/*
 * How long the panel's transient notices last, and why there are two answers.
 *
 * Observed on a real machine, from the diagnostics the app itself exported: an
 * Option press lasting 126ms at 03:01:45, "I didn't catch that. Hold Option
 * and speak again." recorded at :45.391, and the whole thing settled back to
 * idle at :48.397 -- three seconds. The person looked down at their keyboard,
 * looked back up, and asked why the notch was not there. The one notice whose
 * entire job is to ask for another attempt was the one that vanished before it
 * could.
 */

import {
  getPassiveTopUtilityMode,
  isInsideExpandedTopUtility,
  settleTransientVoiceTopStatus,
  transientVoiceNoticeDurationMs,
  TOP_UTILITY_RESULT_NOTICE_MS,
  TOP_UTILITY_RETRY_NOTICE_MS,
} from "../apps/desktop/src/topUtility.ts";

test("a request to try again outlives a glance away", () => {
  // Eight seconds, matching a guidance failure, because both are Toki asking
  // the person to act -- which takes as long as a person takes.
  assert.equal(transientVoiceNoticeDurationMs("no_speech"), TOP_UTILITY_RETRY_NOTICE_MS);
  assert.ok(TOP_UTILITY_RETRY_NOTICE_MS >= 8_000);
});

test("a successful readout still leaves quickly", () => {
  // "Here is what I heard" confirms something that already worked. Keeping it
  // up longer would hang a panel over somebody's work to say nothing new.
  assert.equal(
    transientVoiceNoticeDurationMs("command_ready"),
    TOP_UTILITY_RESULT_NOTICE_MS,
  );
  assert.ok(TOP_UTILITY_RESULT_NOTICE_MS <= 3_000);
});

test("settling clears only the status it was armed for", () => {
  // The timer is set when a transient status appears. If a new capture starts
  // meanwhile, the stale timer must not wipe the new state.
  const noSpeech = {
    enabled: false,
    permission: "granted",
    status: "no_speech",
    error: "I didn't catch that. Hold Option and speak again.",
  };

  const listening = { ...noSpeech, status: "listening" };
  assert.equal(settleTransientVoiceTopStatus(listening, "no_speech"), listening);

  const settled = settleTransientVoiceTopStatus(noSpeech, "no_speech");
  assert.equal(settled.status, "idle");
  assert.equal(settled.error, undefined);
});

/**
 * Whether the pointer is still on the panel, when the panel can change size.
 *
 * The overlay decides this, and it used to read a constant: the region ended
 * a little over two hundred points down however tall the panel really was.
 * Close enough while the panel was a row of buttons, and badly wrong once it
 * grew a list of controls to choose the right answer from -- the pointer
 * would be plainly inside the black, resting on the row it was reaching for,
 * and counted as having left. The panel vanished a third of a second later,
 * every time, exactly as somebody went to choose.
 */
const viewport = { width: 1440, height: 900, scaleFactor: 2 };
const insideX = viewport.width / 2;

test("a pointer on a grown panel is still on the panel", () => {
  // Where the first row of a list of controls sits: well past the old
  // constant, well inside a panel that is actually 470 points tall.
  assert.equal(
    isInsideExpandedTopUtility({ x: insideX, y: 300 }, viewport, 470),
    true,
  );
  assert.equal(
    isInsideExpandedTopUtility({ x: insideX, y: 460 }, viewport, 470),
    true,
  );
});

test("the same pointer was outside when the height was assumed", () => {
  // The bug, stated as the behaviour it used to have.
  assert.equal(
    isInsideExpandedTopUtility({ x: insideX, y: 300 }, viewport),
    false,
  );
});

test("below a grown panel is still outside it", () => {
  assert.equal(
    isInsideExpandedTopUtility({ x: insideX, y: 560 }, viewport, 470),
    false,
  );
});

/**
 * A height that has not been measured must not shrink the region.
 *
 * The panel reports its size after it lays out, so the overlay starts with
 * nothing. Treating nothing as a height of nought would make a region nobody
 * is ever inside, and the panel would collapse the instant it opened.
 */
test("an unmeasured or absurd height falls back rather than shrinking", () => {
  for (const height of [0, -50, Number.NaN, Number.POSITIVE_INFINITY, 10]) {
    assert.equal(
      isInsideExpandedTopUtility({ x: insideX, y: 120 }, viewport, height),
      true,
      `${String(height)} shrank the region`,
    );
  }
});

test("the sides are unchanged by how tall the panel is", () => {
  assert.equal(
    isInsideExpandedTopUtility({ x: 0, y: 300 }, viewport, 470),
    false,
  );
  assert.equal(
    isInsideExpandedTopUtility({ x: viewport.width, y: 300 }, viewport, 470),
    false,
  );
});

/**
 * The panel has to outlive the thing it is judging.
 *
 * A status line expires a few seconds after an answer arrives, and the passive
 * mode is driven by that status, so the panel hid itself while the answer it
 * was judging was still held. The dial went with it. Getting the dial back
 * meant asking Toki something else, which replaces the answer being scored --
 * so the judgement could not be finished at all, only abandoned.
 */
test("a pending judgement keeps the panel reachable", () => {
  assert.equal(getPassiveTopUtilityMode(null), "hidden");
  assert.equal(getPassiveTopUtilityMode(null, false), "hidden");
  assert.equal(
    getPassiveTopUtilityMode(null, true),
    "peek",
    "a held answer must keep a way back to the dial",
  );
});

test("every path that collapses the panel asks the same question", () => {
  // Three of them: the status effect, the pointer-leave timer, and the panel
  // closing itself. One disagreeing would hide the panel a moment after the
  // others revealed it, which is indistinguishable from the original bug.
  const calls = appSource.match(/getPassiveTopUtilityMode\(/gu) ?? [];
  assert.equal(calls.length, 3, "expected exactly three collapse paths");

  assert.match(
    appSource,
    /getPassiveTopUtilityMode\(topStatus, judgeableTraceId != null\)/u,
  );
  assert.match(
    appSource,
    /getPassiveTopUtilityMode\(\s*topStatusRef\.current,\s*judgementPendingRef\.current,\s*\)/u,
  );
  assert.match(
    appSource,
    /getPassiveTopUtilityMode\(topStatusRef\.current, judgeableTraceId != null\)/u,
  );
});

/**
 * The leave timer fires from a listener installed once, so a value read
 * directly would be whatever it was at install time -- always null, since
 * nothing is judgeable when the overlay starts.
 */
test("the leave timer reads the pending judgement through a ref", () => {
  assert.match(appSource, /const judgementPendingRef = useRef\(false\)/u);
  assert.match(
    appSource,
    /judgementPendingRef\.current = judgeableTraceId != null/u,
  );
});

/**
 * Reopening the panel must re-send its height.
 *
 * Entering expanded mode resizes the window to the fixed starting height,
 * `TOP_UTILITY_EXPANDED_HEIGHT`, before the webview measures anything. The
 * measurement then suppresses a send when the value matches what it sent last
 * time -- and on every open after the first, the content is usually exactly as
 * tall as it was before. So the window stayed at the starting height while the
 * content was taller, and the panel was cut off at the window edge: the dial
 * and the subject line visible, whatever sat below them outside the window.
 *
 * Pinned to the source because the bug is the *absence* of a reset, which
 * nothing observable distinguishes from a panel that simply happens to fit.
 */
test("opening the panel forgets the height it last sent", () => {
  const surface = readFileSync(
    path.join(
      scriptsDirectory,
      "..",
      "apps",
      "desktop",
      "src",
      "TokiTopUtilitySurface.tsx",
    ),
    "utf8",
  );

  const hook = surface.slice(surface.indexOf("function useFittedHeight"));
  const reset = hook.indexOf("lastSent.current = 0;");
  const firstSend = hook.indexOf("const send = () => {");

  assert.ok(reset > -1, "the hook must clear the last-sent height");
  assert.ok(
    reset < firstSend,
    "it must be cleared before any measurement can skip itself",
  );

  // The Rust side is the other half of this: it sets the fixed height on every
  // expand, which is what makes the stale value wrong rather than merely stale.
  const lib = readFileSync(
    path.join(
      scriptsDirectory,
      "..",
      "apps",
      "desktop",
      "src-tauri",
      "src",
      "lib.rs",
    ),
    "utf8",
  );
  assert.match(lib, /"expanded" => \{[\s\S]{0,900}TOP_UTILITY_EXPANDED_HEIGHT/u);
});
