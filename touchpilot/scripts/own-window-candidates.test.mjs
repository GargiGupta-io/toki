import assert from "node:assert/strict";
import test from "node:test";

import {
  isOwnWindowCandidate,
  ownWindowOverlapThreshold,
  withoutOwnWindows,
} from "../apps/desktop/src/ownWindowCandidates.ts";

/**
 * Toki must not be able to point at itself.
 *
 * The screenshot is of the whole display, so Toki's panel is in it and the text
 * recogniser reads its words back out as candidates. Its panel renders the
 * command, so the candidate matches the request perfectly by being the request.
 *
 * Measured on one real answer: OCR text "Open the profile menu." at y=119 --
 * Toki's own echo -- scored 124.6 and beat every real control on the screen.
 */

// The notch panel as it actually sits: top of the display, centred, 420 wide.
const panel = { x: 525, y: 33, width: 420, height: 180 };

const at = (x, y, width, height, over = {}) => ({
  id: "c",
  label: "Something",
  role: "ocr_text",
  source: "ocr",
  x,
  y,
  width,
  height,
  ...over,
});

test("Toki's own echo of the command is not a candidate", () => {
  // The exact geometry from the failing answer.
  const echo = at(596, 119, 113, 13, {
    id: "ocr-open-the-profile-menu-28",
    label: "Open the profile menu.",
  });

  assert.equal(isOwnWindowCandidate(echo, [panel]), true);
});

test("a real control nowhere near the panel survives", () => {
  assert.equal(isOwnWindowCandidate(at(1200, 600, 90, 32), [panel]), false);
});

test("a control merely clipped by the panel is still a control", () => {
  /*
   * Not "touches at all". A real button partly under the panel is still real,
   * and dropping it would make Toki blind to the top of every window the panel
   * happens to overlap -- which is every maximised window there is.
   */
  const clipped = at(525, 203, 200, 40); // 25% inside, 75% below
  assert.ok(ownWindowOverlapThreshold > 0.5, "mostly, not merely touching");
  assert.equal(isOwnWindowCandidate(clipped, [panel]), false);
});

test("no known windows filters nothing", () => {
  // Failing to read its own geometry must not blank the screen.
  const candidates = [at(596, 119, 113, 13), at(1200, 600, 90, 32)];

  assert.equal(withoutOwnWindows(candidates, []).length, 2);
});

test("a zero-sized candidate is left alone rather than divided by", () => {
  assert.equal(isOwnWindowCandidate(at(600, 120, 0, 0), [panel]), false);
});

test("filtering happens across every window Toki has open", () => {
  const debugWindow = { x: 100, y: 400, width: 800, height: 500 };
  const kept = withoutOwnWindows(
    [at(596, 119, 113, 13), at(200, 500, 100, 20), at(1300, 700, 80, 30)],
    [panel, debugWindow],
  );

  assert.equal(kept.length, 1);
  assert.equal(kept[0].x, 1300);
});
