import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  markerRect,
  MARKER_MINIMUM_HEIGHT_PX,
  MARKER_MINIMUM_WIDTH_PX,
} from "../apps/desktop/src/guidanceMarker.ts";

/**
 * How guidance is presented once it is correct.
 *
 * Every case here came out of a labelling pass in which the model picked the
 * right control and the row still scored badly. Three of the rows that
 * complained about the marker were scored *useful* -- the answer was right and
 * the drawing let it down -- which makes presentation worth as much here as
 * accuracy.
 */

const scriptsDirectory = path.dirname(fileURLToPath(import.meta.url));
const viewport = { width: 1440, height: 900 };

test("a marker never comes out smaller than something you can see", () => {
  // An icon glyph: what gets reported is often tighter than the button.
  const tiny = markerRect({ x: 700, y: 400, width: 6, height: 6 }, viewport);

  assert.ok(tiny.width >= MARKER_MINIMUM_WIDTH_PX, `width was ${tiny.width}`);
  assert.ok(tiny.height >= MARKER_MINIMUM_HEIGHT_PX, `height was ${tiny.height}`);
});

test("growing a marker keeps it centred on what it names", () => {
  const target = { x: 700, y: 400, width: 6, height: 6 };
  const marker = markerRect(target, viewport);

  // Otherwise a widened marker sits beside the control and reads as pointing
  // at whatever is next to it, which is what "pointing at the wrong thing"
  // looked like in the labels.
  assert.equal(marker.x + marker.width / 2, target.x + target.width / 2);
  assert.equal(marker.y + marker.height / 2, target.y + target.height / 2);
});

test("a target bigger than the floor keeps its own size", () => {
  const marker = markerRect({ x: 100, y: 100, width: 300, height: 90 }, viewport);

  // 8 points of padding each side, and nothing else.
  assert.equal(marker.width, 316);
  assert.equal(marker.height, 106);
});

/**
 * A control in a corner is the case that used to lose its padding.
 *
 * Subtracting the padding put the rectangle at a negative coordinate, so the
 * marker was drawn partly off the display -- least visible exactly where a
 * small control is most likely to be.
 */
test("a marker stays on the display", () => {
  const corner = markerRect({ x: 0, y: 0, width: 20, height: 20 }, viewport);
  assert.ok(corner.x >= 0 && corner.y >= 0);

  const far = markerRect(
    { x: viewport.width - 10, y: viewport.height - 10, width: 10, height: 10 },
    viewport,
  );
  assert.ok(far.x + far.width <= viewport.width);
  assert.ok(far.y + far.height <= viewport.height);
});

test("a marker larger than the display is cut to it, not grown past it", () => {
  const huge = markerRect({ x: 0, y: 0, width: 5000, height: 5000 }, viewport);

  assert.equal(huge.width, viewport.width);
  assert.equal(huge.height, viewport.height);
  assert.equal(huge.x, 0);
  assert.equal(huge.y, 0);
});

const app = readFileSync(
  path.join(scriptsDirectory, "..", "apps", "desktop", "src", "App.tsx"),
  "utf8",
);
const verification = readFileSync(
  path.join(
    scriptsDirectory,
    "..",
    "apps",
    "desktop",
    "src",
    "targetVerification.ts",
  ),
  "utf8",
);

/**
 * Declining to guess is correct behaviour and must not read as a crash.
 *
 * Asking for a star button on a pull request page is a fair question with no
 * answer, and what the overlay said was "target lacks a current-image
 * localization trace and has no structured screen evidence". Toki was right
 * and looked broken.
 */
test("a refusal is shown in words about the screen", () => {
  assert.doesNotMatch(
    verification,
    /error: `Target verification failed/u,
    "the pipeline's own wording must not be what reaches the person",
  );
  assert.match(verification, /error: options\.plain,/u);

  // Required, not optional: a refusal added later cannot quietly go back to
  // showing its internals.
  assert.match(verification, /\n {4}plain: string;\n/u);

  const sites = verification.match(/^ {6}reason:/gmu) ?? [];
  const plains = verification.match(/^ {6}plain: "/gmu) ?? [];
  assert.equal(
    plains.length,
    sites.length,
    "every refusal needs a sentence as well as a reason",
  );

  // The reason is kept, because diagnostics are where precision belongs.
  assert.match(verification, /issues: \[\{ path: "step\.target", message: options\.reason \}\]/u);
});

/**
 * A one-click task ending is not a failure.
 *
 * Toki does not know how many steps a task takes -- every question becomes a
 * one-step plan and the follow-up after a click discovers the rest -- so a task
 * that really was one click ends with a follow-up that finds nothing.
 */
test("a chain that runs out reports a finish, not an error", () => {
  assert.match(app, /guidanceFinished: boolean;/u);
  assert.match(app, /label: "That looks done"/u);

  // Only a continuation can finish. A first answer that finds nothing has
  // found nothing.
  assert.match(
    app,
    /setGuidanceFinished\(\s*traceOptions\.source === "session" && providerResponse\.error != null,\s*\)/u,
  );

  // And it belongs to the answer that produced it, so a new question drops it.
  assert.match(app, /setPendingSuggestions\(\[\]\);\n\s*setGuidanceFinished\(false\);/u);
});
