import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildGuidanceLabel,
  guidanceLabelVersion,
  isLabellingBuild,
  maxRecordedPool,
} from "../apps/desktop/src/guidanceLabels.ts";

/**
 * What a labelled example has to be worth keeping.
 *
 * Every row is a judgement somebody made by hand about a real screen, a real
 * request and a real decision. That is the one kind of data that cannot be
 * generated later or bought, and the one kind that is ruined by a single
 * plausible-looking wrong row: mock rows look identical to good ones, teach
 * the wrong thing quietly, and nobody finds out until a comparison comes back
 * inexplicable.
 */

const snapshot = (over = {}) => ({
  guidanceProviderMode: "real",
  guidanceProviderName: "gemini-vision",
  guidanceProviderError: null,
  guidanceFixture: "safe",
  captureMetadata: {
    activeWindow: { appName: "Firefox", title: "Cisco Networking Academy" },
  },
  guidanceRequest: {
    traceId: "trace-1",
    goal: "Answer the question on the screen.",
    screen: {
      display: { width: 1470, height: 956 },
      candidates: [
        {
          id: "ax-submit-3",
          label: "Submit",
          role: "AXButton",
          source: "accessibility",
          x: 100,
          y: 200,
          width: 90,
          height: 32,
          rank: { score: 64, reasons: ["source-trust:18", "exact-label"] },
        },
      ],
    },
  },
  guidanceResult: {
    step: {
      confidence: 0.91,
      target: {
        candidateId: "ax-submit-3",
        label: "Submit",
        x: 100,
        y: 200,
        width: 90,
        height: 32,
      },
    },
  },
  ...over,
});

const build = (over = {}, score = 100) =>
  buildGuidanceLabel({
    snapshot: snapshot(over),
    score,
    recordedAt: "2026-09-11T10:00:00.000Z",
    enabled: true,
  });

test("a real decision keeps everything the judgement was made from", () => {
  const label = build();

  assert.equal(label.version, guidanceLabelVersion);
  assert.equal(label.verdict, "useful");
  assert.equal(label.goal, "Answer the question on the screen.");
  assert.equal(label.traceId, "trace-1");
  assert.equal(label.context.app, "Firefox");
  assert.equal(label.provider.name, "gemini-vision");
  // The input to the decision, not just its output: without the list that was
  // on offer, "it chose wrong" says nothing about what it should have chosen.
  assert.equal(label.candidates.length, 1);
  assert.equal(label.candidates[0].id, "ax-submit-3");
  assert.deepEqual(label.candidates[0].rankReasons, [
    "source-trust:18",
    "exact-label",
  ]);
  assert.equal(label.chosen.candidateId, "ax-submit-3");
  assert.equal(label.chosen.confidence, 0.91);
  assert.equal(label.refusal, null);
});

test("a refusal is a labelled example too", () => {
  // "It found nothing and that was wrong" is exactly as informative as a bad
  // pick, and rarer -- so it is the row least worth throwing away.
  const label = build(
    {
      guidanceResult: null,
      guidanceProviderError: "Toki is not confident enough to point at this target yet.",
    },
    0,
  );

  assert.equal(label.verdict, "wrong");
  assert.equal(label.chosen, null);
  assert.match(label.refusal, /not confident enough/u);
  assert.equal(label.candidates.length, 1, "what it refused to choose from");
});

test("mock guidance is never kept", () => {
  // It proves plumbing and nothing else. The row would be indistinguishable
  // from a real one.
  assert.equal(build({ guidanceProviderMode: "mock" }), null);
});

test("a fixture run is never kept", () => {
  for (const guidanceFixture of ["risky", "invalid", "low-confidence"]) {
    assert.equal(build({ guidanceFixture }), null, `${guidanceFixture} is a shape, not a screen`);
  }
});

test("nothing anybody can be right or wrong about is not kept", () => {
  // No target and no stated reason for having none.
  assert.equal(build({ guidanceResult: null }), null);
});

test("a request with no goal is not kept", () => {
  assert.equal(build({ guidanceRequest: null }), null);
  const blank = snapshot();
  blank.guidanceRequest.goal = "   ";
  assert.equal(
    buildGuidanceLabel({
      snapshot: blank,
      score: 100,
      recordedAt: "2026-09-11T10:00:00.000Z",
      enabled: true,
    }),
    null,
  );
});

test("no pixels and no audio reach the file", () => {
  // Text and geometry are what the decision was made from anyway. A folder of
  // screenshots of somebody's work is a liability, not a dataset.
  const serialised = JSON.stringify(build());

  assert.doesNotMatch(serialised, /imageBase64|audioBase64|screenshot/iu);
});

test("a wrong row can name the control that should have won", () => {
  /*
   * "Wrong" alone says the pick was bad and nothing about what to do next,
   * and the two causes need opposite fixes. In the list and not chosen is a
   * prompt or a model problem; never in the list is a collection problem, and
   * no model fixes that one.
   */
  const label = buildGuidanceLabel({
    snapshot: snapshot({
      guidanceRequest: {
        ...snapshot().guidanceRequest,
        screen: {
          display: { width: 1470, height: 956 },
          candidates: [
            ...snapshot().guidanceRequest.screen.candidates,
            {
              id: "ax-next-9",
              label: "Next question",
              role: "AXButton",
              source: "accessibility",
              x: 400,
              y: 500,
              width: 80,
              height: 30,
            },
          ],
        },
      },
    }),
    score: 0,
    recordedAt: "2026-09-11T10:00:00.000Z",
    shouldHaveChosen: { kind: "candidate", candidateId: "ax-next-9" },
    enabled: true,
  });

  assert.deepEqual(label.shouldHaveChosen, {
    kind: "candidate",
    candidateId: "ax-next-9",
  });
});

test("not being in the list at all is the answer worth recording", () => {
  // The measurement this whole thing exists for: twenty candidates are sent
  // out of the two hundred and thirty-seven the walk now collects.
  const label = build({}, 0);
  const marked = buildGuidanceLabel({
    snapshot: snapshot(),
    score: 0,
    recordedAt: "2026-09-11T10:00:00.000Z",
    shouldHaveChosen: { kind: "not-offered" },
    enabled: true,
  });

  assert.equal(label.shouldHaveChosen, null, "unmarked until somebody marks it");
  assert.deepEqual(marked.shouldHaveChosen, { kind: "not-offered" });
});

test("a correction that contradicts its own row is refused", () => {
  // Naming a control that was never sent contradicts the candidate list
  // sitting beside it; naming the one Toki chose says "this was wrong, and it
  // should have been this" about the same control. Either would read as a
  // gold answer later and poison a comparison.
  const invented = buildGuidanceLabel({
    snapshot: snapshot(),
    score: 0,
    recordedAt: "2026-09-11T10:00:00.000Z",
    shouldHaveChosen: { kind: "candidate", candidateId: "ax-never-sent" },
    enabled: true,
  });
  const itself = buildGuidanceLabel({
    snapshot: snapshot(),
    score: 0,
    recordedAt: "2026-09-11T10:00:00.000Z",
    shouldHaveChosen: { kind: "candidate", candidateId: "ax-submit-3" },
    enabled: true,
  });

  assert.equal(invented.shouldHaveChosen, null);
  assert.equal(itself.shouldHaveChosen, null);
  // The row itself survives. The verdict was still a real judgement.
  assert.equal(invented.verdict, "wrong");
});

const poolOf = (n) =>
  Array.from({ length: n }, (_, index) => ({
    id: `ax-pool-${index}`,
    label: `Pool ${index}`,
    role: "AXButton",
    source: "accessibility",
    x: index,
    y: index,
    width: 40,
    height: 20,
    rank: { score: 60 - index, reasons: [] },
  }));

test("what the budget cut is recorded apart from what was sent", () => {
  /*
   * The measurement the whole file exists for. A control sitting in the pool
   * means the walk found it and the slice of twenty dropped it, which is a
   * budget to change; a control in neither list was never found at all, which
   * is the probe. From the twenty that were sent the two look identical.
   */
  const label = buildGuidanceLabel({
    snapshot: snapshot({
      guidanceCandidatePool: [
        ...snapshot().guidanceRequest.screen.candidates,
        ...poolOf(3),
      ],
    }),
    score: 0,
    recordedAt: "2026-09-11T10:00:00.000Z",
    enabled: true,
  });

  assert.equal(label.pool.length, 3, "only the ones that were cut");
  assert.equal(label.poolTotal, 4, "sent plus cut");
  assert.ok(
    label.pool.every((candidate) => candidate.id.startsWith("ax-pool-")),
    "a candidate already in `candidates` is not stored twice",
  );
});

test("a control that was collected but never sent is a real answer", () => {
  const label = buildGuidanceLabel({
    snapshot: snapshot({ guidanceCandidatePool: poolOf(3) }),
    score: 0,
    recordedAt: "2026-09-11T10:00:00.000Z",
    shouldHaveChosen: { kind: "candidate", candidateId: "ax-pool-1" },
    enabled: true,
  });

  assert.deepEqual(label.shouldHaveChosen, {
    kind: "candidate",
    candidateId: "ax-pool-1",
  });
});

test("the pool is capped, and never at the expense of the mark", () => {
  // Ranked, so the head is what came closest to the budget. Dropping the one
  // row somebody actually pointed at, to save kilobytes, would defeat the
  // point of keeping any of this.
  const far = maxRecordedPool + 40;
  const label = buildGuidanceLabel({
    snapshot: snapshot({ guidanceCandidatePool: poolOf(far) }),
    score: 0,
    recordedAt: "2026-09-11T10:00:00.000Z",
    shouldHaveChosen: { kind: "candidate", candidateId: `ax-pool-${far - 1}` },
    enabled: true,
  });

  assert.equal(label.pool.length, maxRecordedPool + 1);
  assert.equal(label.poolTotal, far + 1);
  assert.ok(
    label.pool.some((candidate) => candidate.id === `ax-pool-${far - 1}`),
    "the marked control survives the cap wherever it ranked",
  );
});

test("a note is kept in the person's own words", () => {
  /*
   * Worth more than it looks. Picking a candidate only works when the right
   * control was collected, and the case this file exists to count is the one
   * where it was not -- no id to point at, and a sentence is the only way to
   * say what should have happened. It is also the only field that says why.
   */
  const label = buildGuidanceLabel({
    snapshot: snapshot(),
    score: 0,
    recordedAt: "2026-09-17T18:00:00.000Z",
    note: "  it pointed at the browser tab,\n not the search box  ",
    enabled: true,
  });

  assert.equal(
    label.note,
    "it pointed at the browser tab, not the search box",
    "whitespace a keyboard produced is not part of the note",
  );
});

test("an empty note is absent rather than blank", () => {
  assert.equal(build().note, null);
  assert.equal(
    buildGuidanceLabel({
      snapshot: snapshot(),
      score: 100,
      recordedAt: "2026-09-17T18:00:00.000Z",
      note: "   ",
      enabled: true,
    }).note,
    null,
  );
});

test("a pasted essay is trimmed rather than refused", () => {
  // A note is a sentence about one answer. Unlike a typed command, there is no
  // cost to keeping a truncated one -- so it is cut rather than dropped.
  const label = buildGuidanceLabel({
    snapshot: snapshot(),
    score: 0,
    recordedAt: "2026-09-17T18:00:00.000Z",
    note: "x".repeat(900),
    enabled: true,
  });

  assert.equal(label.note.length, 500);
});

test("a shipped build keeps nothing at all", () => {
  /*
   * The panel this lives in is not developer-only: "Open Debug" is a permanent
   * item in the tray menu of every build, so anyone who downloads the app can
   * reach it. Collection is decided when the app is compiled and there is no
   * setting that turns it on afterwards.
   */
  assert.equal(isLabellingBuild({}), false);
  assert.equal(isLabellingBuild({ VITE_TOKI_LABELLING: "" }), false);
  assert.equal(isLabellingBuild({ VITE_TOKI_LABELLING: "0" }), false);
  assert.equal(isLabellingBuild({ VITE_TOKI_LABELLING: "1" }), true);

  assert.equal(
    buildGuidanceLabel({
      snapshot: snapshot(),
      score: 100,
      recordedAt: "2026-09-11T10:00:00.000Z",
      enabled: false,
    }),
    null,
  );
});

/**
 * The judgement has to be about the answer that was on screen.
 *
 * The panel and the overlay are fed on a publish loop rather than in
 * lockstep, and pressing a button is a decision made over seconds. A command
 * started in that gap -- by a gesture, by the talk key, by a workflow step
 * advancing on its own -- would leave the overlay holding a different request,
 * and the row would record that request's candidates under a verdict about the
 * previous one. Silently, and indistinguishably from a real row.
 *
 * Pinned against the source because the check lives in the window rather than
 * in a module: this is the same thing lock-recovery.test.mjs does.
 */
const appSource = readFileSync(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "apps",
    "desktop",
    "src",
    "App.tsx",
  ),
  "utf8",
);

test("a verdict names the answer it is judging, and is refused otherwise", () => {
  // The panel sends what it was showing.
  assert.match(
    appSource,
    /type: "label-guidance",[\s\S]{0,400}traceId: judgeableTraceId/u,
  );

  // The overlay compares before writing anything.
  const keep = appSource.slice(
    appSource.indexOf("async function keepGuidanceLabel("),
    appSource.indexOf("const label = buildGuidanceLabel({", appSource.indexOf("async function keepGuidanceLabel(")),
  );
  assert.match(keep, /judgedTraceId !== currentTraceId/u);
  assert.match(keep, /The screen moved on/u);
  assert.ok(
    keep.indexOf("return;") < keep.length,
    "a mismatch must stop before the row is built",
  );
});

test("the panel is told which answer it is looking at", () => {
  // Without this the panel has nothing to send, and the check above is a
  // comparison of two nulls that always passes.
  assert.match(appSource, /judgeableTraceId,/u);
  assert.match(
    appSource,
    /setJudgeableTraceId\(event\.payload\.judgeableTraceId\)/u,
  );
});

/**
 * The answer stays judgeable after the screen moves on.
 *
 * Judging used to read whatever the overlay held at that instant, and the
 * overlay lets go by itself: a hard failure clears the request, the next one
 * clears it, following the answer ends the session. So the row that matters
 * most -- a wrong pick with the right control plainly visible -- was usually
 * gone by the time anybody reached for the dial, and a count of rows read
 * that as nobody labelling rather than nobody being able to.
 *
 * What must not come back is judging across answers, so the held one is
 * cleared when a new request starts and the trace is still compared.
 */
test("the last answer stays judgeable until something supersedes it", () => {
  // Held, and filled from the same question the builder asks.
  assert.match(appSource, /canJudge\(debugSnapshot\)/u);
  assert.match(appSource, /setJudgeableSnapshot\(debugSnapshot\)/u);

  /*
   * Never emptied, only replaced.
   *
   * Clearing it when a request started was the first attempt and it was still
   * too eager: Toki takes the next hop by itself the moment a click lands on
   * a target, so the answer somebody was halfway through judging was wiped by
   * Toki getting on with the job. The trace check and the goal shown beside
   * the dial are what stop a judgement reaching the wrong answer.
   */
  assert.equal(
    (appSource.match(/setJudgeableSnapshot\(null\)/gu) ?? []).length,
    0,
    "the held answer must outlive the request that follows it",
  );

  // Which means the panel has to say which answer the dial is about.
  assert.match(appSource, /judgeableGoal,/u);
  assert.match(appSource, /setJudgeableGoal\(event\.payload\.judgeableGoal\)/u);

  // The row is built from the held answer, not from the live snapshot.
  const start = appSource.indexOf("async function keepGuidanceLabel(");
  const keep = appSource.slice(
    start,
    appSource.indexOf("append_guidance_label", start),
  );
  assert.match(keep, /snapshot: judgeableSnapshot/u);
  assert.doesNotMatch(keep, /snapshot: debugSnapshot/u);

  // And the guard still refuses a judgement about a different answer.
  assert.match(keep, /judgedTraceId !== currentTraceId/u);
});

/**
 * The answer must not change under a judgement already half made.
 *
 * Holding the last judgeable answer was not enough. Choosing one of Toki's
 * own suggestions writes a new result onto the same request -- same trace,
 * same goal -- so the wrong answer somebody was part way through judging was
 * swapped for the right one that their own correction produced. The panel
 * showed the same goal throughout and had no way to say otherwise, and a
 * score of eight was about to be filed against a correct answer.
 *
 * A row like that is the worst kind: it teaches that the right control was
 * the wrong one, and it looks exactly like every honest row in the file.
 */
test("an answer being judged is pinned until the judgement is sent", () => {
  // The panel says when somebody has started.
  assert.match(appSource, /const judgementStarted =/u);
  assert.match(appSource, /type: "hold-judgeable",\n\s+held: judgementStarted,/u);

  // Any of the three is a judgement under way.
  const started = appSource.slice(
    appSource.indexOf("const judgementStarted ="),
    appSource.indexOf("useEffect", appSource.indexOf("const judgementStarted =")),
  );
  assert.match(started, /labelScoreDraft !== usefulAtOrAbove/u);
  assert.match(started, /labelNote\.trim\(\)\.length > 0/u);
  assert.match(started, /labelCorrection != null/u);

  // And the overlay stops replacing it, before it asks whether it could.
  const capture = appSource.slice(
    appSource.indexOf("judgeableHeldRef.current) {"),
    appSource.indexOf("}, [debugSnapshot]);"),
  );
  assert.match(capture, /return;/u);
  assert.ok(
    capture.indexOf("return;") < capture.indexOf("canJudge(debugSnapshot)"),
    "the hold must be checked before the snapshot is taken",
  );
});

/**
 * Reaching for the dial must not advance the thing being judged.
 *
 * Toki watches every click on the display and treats one on its own target as
 * "done, find the next step". The monitor reports a position and nothing
 * else, so pressing the dial counted as working: three fresh requests fired
 * in thirteen seconds, and the judgement had no subject left by the time
 * anybody made it.
 */
test("a click on Toki's own panel is not progress on the task", () => {
  const start = appSource.indexOf('listen<ClickAwareNativeClick>');
  assert.ok(start > 0, "the click listener moved");
  const handler = appSource.slice(start, start + 1800);

  assert.match(handler, /clickLandedOnOwnWindow\(click, await readOwnWindowFrames\(\)\)/u);

  // Before the hit test, or the advance has already been decided.
  assert.ok(
    handler.indexOf("clickLandedOnOwnWindow") <
      handler.indexOf("isClickInsideTarget"),
    "the check must come before the target hit test",
  );

  // The overlay covers the whole display, so listing it would ignore
  // every click there is.
  const windows = appSource.match(/const ownClickableWindows = \[([^\]]*)\]/u);
  assert.ok(windows != null, "the window list moved");
  assert.doesNotMatch(windows[1], /overlay/u);
});

/**
 * A command sent between windows must not be able to vanish.
 *
 * The overlay subscribed inside an effect that depends on the debug snapshot,
 * so it unsubscribed and resubscribed many times a second -- the only way its
 * closure could see current state. `listen` resolves a tick after it is
 * called, so each of those cycles left a gap with nothing subscribed, and a
 * command emitted into the gap was dropped with no error anywhere.
 *
 * Invisible for a command somebody presses and fatal for one the panel sends
 * by itself: the request for the list of controls fires once, so landing in
 * the gap meant "Fetching what it had to choose from..." for ever.
 */
test("the overlay subscribes to commands once, not on every snapshot", () => {
  const start = appSource.indexOf(
    'listen<OverlayCommand>("toki://overlay-command"',
  );
  assert.ok(start > 0, "the command listener moved");

  // Through a ref, so the handler is current without resubscribing.
  assert.match(appSource, /overlayCommandHandlerRef\.current = async/u);
  assert.match(
    appSource.slice(start, start + 200),
    /overlayCommandHandlerRef\.current\(event\)/u,
  );

  // And the effect that subscribes depends on nothing.
  const effect = appSource.slice(start, appSource.indexOf("}, []);", start) + 7);
  assert.ok(
    effect.endsWith("}, []);"),
    "the subscription must not re-run on state",
  );
});

/**
 * And if one is dropped anyway, the panel says so rather than waiting.
 *
 * A cross-window request has no delivery guarantee worth relying on, so
 * asking once and trusting it leaves a panel that looks busy for ever. It
 * repeats while it waits and gives up out loud.
 */
test("the panel keeps asking for the controls, then stops and says so", () => {
  // The trailing comma is the emit; the declaration above has none.
  const start = appSource.indexOf('type: "request-label-choices",');
  assert.ok(start > 0, "the panel's request moved");
  const around = appSource.slice(start, start + 1400);

  assert.match(around, /setInterval/u);
  assert.match(around, /attempts > \d+/u);
  assert.match(around, /Could not reach the list of controls/u);
  assert.match(around, /clearInterval/u);
});

/**
 * Nothing to judge means the dial cannot be moved.
 *
 * The first real attempt at this set the dial to nought and typed a note
 * before finding out there was no answer to attach them to. Refusing at
 * submit is too late to be anything but annoying.
 */
test("the panel's form goes inert when there is no answer", () => {
  const surface = readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "apps",
      "desktop",
      "src",
      "TokiTopUtilitySurface.tsx",
    ),
    "utf8",
  );

  assert.match(surface, /data-idle=\{!labelling\.hasAnswer\}/u);
  assert.match(surface, /disabled=\{!labelling\.hasAnswer\}/u);
  // Genuinely inert, not only dimmed.
  assert.match(surface, /tabIndex=\{disabled \? -1 : 0\}/u);
  assert.match(surface, /aria-disabled=\{disabled\}/u);
});

/**
 * The correction has to reach the row the panel writes.
 *
 * Naming the right control was only ever possible in the debug window: the
 * panel's path never passed `shouldHaveChosen` at all, so a judgement made
 * there could not carry one, and every row made from the panel came out
 * uncorrected. That looked like nobody bothering and was the surface being
 * unable to record it, which is the kind of gap a count of corrected rows
 * will never reveal on its own.
 *
 * Pinned against the source for the same reason the trace check above is:
 * the wiring runs between two windows and no module can be handed it.
 */
test("a correction made in the panel reaches the row", () => {
  // The panel sends it with the score, in the same command.
  assert.match(
    appSource,
    /type: "label-guidance",[\s\S]{0,600}shouldHaveChosen: correctionIsAnswerable\(score\)/u,
  );

  // The overlay hands it to the builder rather than dropping it on arrival.
  const start = appSource.indexOf("async function keepGuidanceLabel(");
  // Bounded by the write itself, which is the last thing the function does.
  // An unbounded slice would pass on the string turning up anywhere later.
  const keep = appSource.slice(
    start,
    appSource.indexOf("append_guidance_label", start),
  );
  assert.ok(keep.length > 0 && keep.length < 4000, `slice was ${keep.length}`);
  assert.match(keep, /shouldHaveChosen: ShouldHaveChosen \| null/u);
  assert.match(keep, /\n\s+shouldHaveChosen,\n/u);
});

/**
 * One row, not two.
 *
 * The debug window writes a second row for a correction because its verdict is
 * already committed before the list opens, and that row has to carry a score:
 * the bottom of the dial, since no other number is honest for it. Doing the
 * same from the panel would overwrite whatever the dial actually said with a
 * nought, which is precisely what the dial was added to stop.
 */
test("the panel's correction does not arrive as a second row", () => {
  const send = appSource.slice(
    appSource.indexOf("function sendVerdict(score: number) {"),
    appSource.indexOf(
      "setLabelChoiceQuery(\"\");",
      appSource.indexOf("function sendVerdict(score: number) {"),
    ),
  );

  // One command out, carrying both halves of the judgement.
  assert.equal(
    (send.match(/emitTo\(/gu) ?? []).length,
    1,
    "a second emit would be a second row",
  );
  assert.match(send, /shouldHaveChosen:/u);
  assert.match(send, /score,/u);
});

/**
 * A correction that was thrown away has to be said out loud.
 *
 * The builder drops one that contradicts its own row -- a control in neither
 * list, or the very one Toki already chose. The row is still written, so the
 * panel would otherwise answer "kept" while discarding the half of the
 * judgement that took longest to make.
 */
test("a dropped correction is reported, not swallowed", () => {
  assert.match(appSource, /Kept, but without the correction/u);
  assert.match(
    appSource,
    /shouldHaveChosen != null && label\.shouldHaveChosen == null/u,
  );
});

/**
 * A corrupt score must not file itself as a success.
 *
 * clampScore answers the midpoint for nonsense, which suits a dial mid-drag
 * and is exactly wrong here: the midpoint derives to "useful", so a bad value
 * would record Toki as having been right about something nobody judged.
 */
test("a score that is not a number is refused, not nudged to the middle", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "wrong", null, {}]) {
    assert.equal(build({}, bad), null, `${String(bad)} was kept`);
  }

  // `undefined` cannot go through the helper, whose default parameter would
  // substitute a real score, so the omission is tested where it would happen.
  assert.equal(
    buildGuidanceLabel({
      snapshot: snapshot(),
      recordedAt: "2026-09-11T10:00:00.000Z",
      enabled: true,
    }),
    null,
    "a missing score was kept",
  );
});

test("a real score at either end is still kept", () => {
  assert.equal(build({}, 0).verdict, "wrong");
  assert.equal(build({}, 100).verdict, "useful");
  assert.equal(build({}, 0).score, 0);
  assert.equal(build({}, 100).score, 100);
});
