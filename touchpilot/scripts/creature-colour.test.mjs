import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  applyCreatureColour,
  creatureBaseHex,
  creatureTintFor,
  identityTint,
  isLiteralColourState,
  rgbToHsl,
  tintColour,
  tintRgba,
  parseColour,
} from "../apps/desktop/src/creatureColour.ts";
import { firstRunColours } from "../apps/desktop/src/firstRun.ts";

/*
 * The first thing Toki ever asks for is which colour it should be. Until now
 * the answer painted a static mark on the card and nothing else, and the living
 * creature read a fixed table of blues -- so the question was decorative, which
 * is worse than not asking it.
 */

function hueOf(value) {
  return rgbToHsl(parseColour(value)).h;
}

const hslOf = (value) => rgbToHsl(parseColour(value));

test("every choice is a real change, including the default one", () => {
  /*
   * The creature's palette is written in one blue, and a choice is measured
   * from that rather than from whichever option happens to be first. When the
   * two were the same value, picking the default meant multiplying by one --
   * which was correct while the default *was* the colour it is drawn in, and
   * wrong the moment the options became pastels.
   */
  for (const option of firstRunColours) {
    const tint = creatureTintFor(option.id);
    assert.equal(
      tint.saturationScale < 0.95,
      true,
      `${option.id} must soften the creature`,
    );
  }

  assert.equal(tintColour(creatureBaseHex, identityTint), creatureBaseHex);
});

test("every state turns by the same angle, so the family survives", () => {
  // The creature is not one colour: resting, listening and thinking are
  // deliberately different tones, and that difference is what makes a glance at
  // it informative. Overwriting them all with one hex would flatten it into a
  // blob that never changes.
  const tint = creatureTintFor("mint");
  const before = { idle: "#2A9BFF", listening: "#24BEFF", thinking: "#5A6EFF" };
  const after = Object.fromEntries(
    Object.entries(before).map(([k, v]) => [k, tintColour(v, tint)]),
  );

  const gapBefore = hueOf(before.thinking) - hueOf(before.idle);
  const gapAfter = hueOf(after.thinking) - hueOf(after.idle);

  assert.ok(Math.abs(gapBefore - gapAfter) < 1.5, "the spread between states is kept");
  assert.ok(Math.abs(hueOf(after.idle) - hueOf("#A6DCC6")) < 1.5, "resting becomes the chosen colour");
});

test("every state softens together, and keeps its place in the order", () => {
  /*
   * Hue alone used to travel, on the reasoning that moving saturation and
   * lightness makes some choices muddy and others fluorescent. That holds for
   * arbitrary colours; it does not hold for a set chosen to be soft, and hue
   * alone cannot make a fully saturated blob quiet.
   *
   * What has to survive is the *order*: a listening creature is brighter than
   * a resting one, and a glance at it is informative because of that. The
   * absolute values are allowed to move; the relationship is not.
   */
  for (const option of firstRunColours) {
    const tint = creatureTintFor(option.id);
    const idle = hslOf(tintColour("#2A9BFF", tint));
    const listening = hslOf(tintColour("#24BEFF", tint));

    assert.ok(idle.s < 0.92, `${option.id} rests softer than it was drawn`);
    // The gap, not the direction: listening is a different tone from resting,
    // and softening must not collapse the two into one.
    const gapBefore = hslOf("#24BEFF").l - hslOf("#2A9BFF").l;
    const gapAfter = listening.l - idle.l;
    assert.ok(
      Math.abs(gapBefore - gapAfter) < 0.02,
      `${option.id} keeps resting and listening apart`,
    );
  }
});

test("softening stops short of grey and short of invisible", () => {
  // Grey is what this interface uses for paused, and a creature pale enough to
  // vanish into a white document is worse than a loud one.
  for (const option of firstRunColours) {
    const { s, l } = hslOf(tintColour("#2A9BFF", creatureTintFor(option.id)));

    assert.ok(s >= 0.3, `${option.id} is still a colour`);
    assert.ok(l <= 0.82, `${option.id} is still findable on white`);
  }
});

test("failure still looks like failure, whatever was chosen", () => {
  // Red means something went wrong. Rotating it would leave a green Toki
  // reporting failure in a green that looks like everything else it does.
  assert.equal(isLiteralColourState("error"), true);

  const errorVisual = { fillColor: "#FF5470", shadowColor: "rgba(82, 10, 45, 0.52)" };
  const applied = applyCreatureColour(errorVisual, "error", creatureTintFor("mint"));

  assert.equal(applied.fillColor, "#FF5470");
  assert.equal(applied.shadowColor, errorVisual.shadowColor);
});

test("the shadow is turned with the body", () => {
  // A blue creature casts a blue-black shadow. Leaving it behind puts a blue
  // halo under a green blob.
  const applied = applyCreatureColour(
    { fillColor: "#2A9BFF", shadowColor: "rgba(2, 13, 34, 0.5)" },
    "idle",
    creatureTintFor("blossom"),
  );

  assert.notEqual(applied.shadowColor, "rgba(2, 13, 34, 0.5)");
  assert.match(applied.shadowColor, /^rgba\(\d+, \d+, \d+, 0\.5\)$/u, "the alpha survives");
});

test("a grey is left grey", () => {
  // The paused state is deliberately drained of colour. Rotating a grey would
  // invent a hue where the design had none.
  const tint = creatureTintFor("mint");
  assert.equal(tintColour("#808080", tint), "#808080");
  assert.equal(tintRgba("rgba(0, 0, 0, 0.42)", tint), "rgba(0, 0, 0, 0.42)");
});

test("nonsense is passed through rather than turned into black", () => {
  const tint = creatureTintFor("mint");
  assert.equal(tintColour("not a colour", tint), "not a colour");
  assert.equal(tintRgba("var(--something)", tint), "var(--something)");
});

// --- Wiring ---------------------------------------------------------------

const puck = readFileSync(new URL("../apps/desktop/src/BlobPuck.tsx", import.meta.url), "utf8");
const firstRunCard = readFileSync(
  new URL("../apps/desktop/src/TokiFirstRun.tsx", import.meta.url),
  "utf8",
);

test("the lock colours are applied after the rotation, not before", () => {
  // Amber means checking and teal means locked on. Rotating those would leave a
  // green Toki unable to say either.
  const applyAt = puck.indexOf("applyCreatureColour(blobPuckVisuals[mode]");
  const lockAt = puck.indexOf("...blobPuckLockVisuals[lockState]");

  assert.ok(applyAt > 0 && lockAt > applyAt, "lock colours must win");
});

test("choosing a colour changes the creature, not just the card", () => {
  // "Click one to bring me to life" is a promise about the thing in the notch.
  assert.match(firstRunCard, /toki:\/\/creature-colour/u);
  assert.match(firstRunCard, /emitTo\("overlay"/u);
});
