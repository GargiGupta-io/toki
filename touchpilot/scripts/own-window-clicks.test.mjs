import assert from "node:assert/strict";
import test from "node:test";

import {
  clickLandedOnOwnWindow,
  frameFromWindow,
} from "../apps/desktop/src/ownWindowClicks.ts";

/**
 * Reaching for Toki's panel must not count as doing the task.
 *
 * Toki watches every click on the display, and one that lands on the control
 * it is pointing at means "done, find the next step". The monitor reports a
 * position and nothing else, so pressing the dial to say an answer was wrong
 * advanced that very answer -- and once it advanced there was nothing left to
 * judge. Three fresh requests fired in thirteen seconds that way.
 */

const panel = { x: 440, y: 28, width: 320, height: 170 };

test("a click on the panel is Toki's own, not the task", () => {
  assert.equal(clickLandedOnOwnWindow({ x: 600, y: 100 }, [panel]), true);
  // The dial sits near the left of the panel, which is where this went wrong.
  assert.equal(clickLandedOnOwnWindow({ x: 465, y: 130 }, [panel]), true);
});

test("a click on the application underneath is left alone", () => {
  assert.equal(clickLandedOnOwnWindow({ x: 200, y: 400 }, [panel]), false);
  assert.equal(clickLandedOnOwnWindow({ x: 600, y: 500 }, [panel]), false);
  assert.equal(clickLandedOnOwnWindow({ x: 439, y: 100 }, [panel]), false);
});

test("the edges belong to the panel, and nothing beyond them does", () => {
  assert.equal(clickLandedOnOwnWindow({ x: 440, y: 28 }, [panel]), true);
  assert.equal(clickLandedOnOwnWindow({ x: 760, y: 198 }, [panel]), true);
  assert.equal(clickLandedOnOwnWindow({ x: 761, y: 198 }, [panel]), false);
  assert.equal(clickLandedOnOwnWindow({ x: 760, y: 199 }, [panel]), false);
});

/**
 * A window with no area claims nothing.
 *
 * A hidden or not-yet-laid-out window reports a size of nought. Treated as a
 * region it would swallow any click at its corner, which on a window parked
 * at the origin is a click in the top left of the screen.
 */
test("a window with no size swallows nothing", () => {
  const empty = { x: 0, y: 0, width: 0, height: 0 };
  assert.equal(clickLandedOnOwnWindow({ x: 0, y: 0 }, [empty]), false);
  assert.equal(clickLandedOnOwnWindow({ x: 5, y: 5 }, [empty]), false);
});

test("no windows means no click is ever Toki's", () => {
  assert.equal(clickLandedOnOwnWindow({ x: 600, y: 100 }, []), false);
});

test("any one of several windows is enough", () => {
  const debugWindow = { x: 900, y: 300, width: 400, height: 500 };
  assert.equal(
    clickLandedOnOwnWindow({ x: 1000, y: 400 }, [panel, debugWindow]),
    true,
  );
  assert.equal(
    clickLandedOnOwnWindow({ x: 850, y: 400 }, [panel, debugWindow]),
    false,
  );
});

/**
 * Pixels are not points.
 *
 * Clicks arrive in points from the top left of the display; window geometry
 * comes back in device pixels. On a Retina display, skipping the division
 * puts the panel at twice its real distance from the corner, so every
 * comparison above is wrong by a factor of two.
 */
test("a retina frame is converted to the coordinates a click arrives in", () => {
  const frame = frameFromWindow({ x: 880, y: 56 }, { width: 640, height: 340 }, 2);

  assert.deepEqual(frame, { x: 440, y: 28, width: 320, height: 170 });
  assert.equal(clickLandedOnOwnWindow({ x: 600, y: 100 }, [frame]), true);
});

test("a scale factor of one changes nothing, and a broken one is ignored", () => {
  const same = { x: 10, y: 20 };
  const size = { width: 30, height: 40 };

  assert.deepEqual(frameFromWindow(same, size, 1), {
    x: 10,
    y: 20,
    width: 30,
    height: 40,
  });
  // Nought would divide the frame into infinity and claim the whole screen.
  assert.deepEqual(frameFromWindow(same, size, 0), {
    x: 10,
    y: 20,
    width: 30,
    height: 40,
  });
});
