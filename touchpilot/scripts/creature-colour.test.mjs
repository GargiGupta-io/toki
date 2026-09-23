import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  applyCreatureColour,
  creatureBaseHex,
  creatureTintFor,
  identityTint,
  isIdentityTint,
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
      isIdentityTint(tint),
      false,
      `${option.id} must actually move the creature`,
    );
  }

  assert.equal(tintColour(creatureBaseHex, identityTint), creatureBaseHex);
});

test("every state turns by the same angle, so the family survives", () => {
  // The creature is not one colour: resting, listening and thinking are
  // deliberately different tones, and that difference is what makes a glance at
  // it informative. Overwriting them all with one hex would flatten it into a
  // blob that never changes.
  const tint = creatureTintFor("coral");
  const before = { idle: "#2A9BFF", listening: "#24BEFF", thinking: "#5A6EFF" };
  const after = Object.fromEntries(
    Object.entries(before).map(([k, v]) => [k, tintColour(v, tint)]),
  );

  const gapBefore = hueOf(before.thinking) - hueOf(before.idle);
  const gapAfter = hueOf(after.thinking) - hueOf(after.idle);

  assert.ok(Math.abs(gapBefore - gapAfter) < 1.5, "the spread between states is kept");
  assert.ok(Math.abs(hueOf(after.idle) - hueOf("#F4835B")) < 1.5, "resting becomes the chosen colour");
});

test("the spread between states survives being recoloured", () => {
  /*
   * Hue alone used to travel, on the reasoning that moving saturation and
   * lightness makes some choices muddy and others fluorescent. That holds for
   * arbitrary colours and not for a chosen set -- and hue alone cannot carry a
   * colour that is meant to be gentler than the one it was drawn in.
   *
   * What has to survive is the *spread*: a listening creature is a different
   * tone from a resting one, and a glance at it is informative because of
   * that. The absolute values are allowed to move; the distance is not.
   */
  for (const option of firstRunColours) {
    const tint = creatureTintFor(option.id);
    const idle = hslOf(tintColour("#2A9BFF", tint));
    const listening = hslOf(tintColour("#24BEFF", tint));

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

test("no choice can reach literal grey or literal white", () => {
  /*
   * Grey is what this interface uses for paused, so a creature that reached it
   * would be reporting a state it is not in. And the first pastel set proved
   * the other end: chalky enough and the creature washes out against a dark
   * window and reads as switched off. These are the rails, not the target.
   */
  for (const option of firstRunColours) {
    const { s, l } = hslOf(tintColour("#2A9BFF", creatureTintFor(option.id)));

    assert.ok(s >= 0.1, `${option.id} still has a hue at all`);
    assert.ok(l <= 0.9, `${option.id} is not literally white`);
  }
});

test("failure still looks like failure, whatever was chosen", () => {
  // Red means something went wrong. Rotating it would leave a green Toki
  // reporting failure in a green that looks like everything else it does.
  assert.equal(isLiteralColourState("error"), true);

  const errorVisual = { fillColor: "#FF5470", shadowColor: "rgba(82, 10, 45, 0.52)" };
  const applied = applyCreatureColour(errorVisual, "error", creatureTintFor("coral"));

  assert.equal(applied.fillColor, "#FF5470");
  assert.equal(applied.shadowColor, errorVisual.shadowColor);
});

test("the shadow is turned with the body", () => {
  // A blue creature casts a blue-black shadow. Leaving it behind puts a blue
  // halo under a green blob.
  const applied = applyCreatureColour(
    { fillColor: "#2A9BFF", shadowColor: "rgba(2, 13, 34, 0.5)" },
    "idle",
    creatureTintFor("plum"),
  );

  assert.notEqual(applied.shadowColor, "rgba(2, 13, 34, 0.5)");
  assert.match(applied.shadowColor, /^rgba\(\d+, \d+, \d+, 0\.5\)$/u, "the alpha survives");
});

test("a grey is left grey", () => {
  // The paused state is deliberately drained of colour. Rotating a grey would
  // invent a hue where the design had none.
  const tint = creatureTintFor("coral");
  assert.equal(tintColour("#808080", tint), "#808080");
  assert.equal(tintRgba("rgba(0, 0, 0, 0.42)", tint), "rgba(0, 0, 0, 0.42)");
});

test("nonsense is passed through rather than turned into black", () => {
  const tint = creatureTintFor("coral");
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

test("the distance from the failure colour is recorded, not enforced", () => {
  /*
   * This interface says "something failed" in red, and a warm creature is that
   * red's neighbour. The coral's listening tone sits fifteen degrees away,
   * which is the narrowest gap in the set and narrower than any blue creature
   * had -- so a failure is read from the card and the creature's shape rather
   * than from hue alone.
   *
   * Pinned rather than forbidden, because it is the owner's palette and the
   * cost is theirs to weigh. What this catches is the gap closing further
   * without anybody noticing.
   */
  const errorHue = hueOf("#FF5470");
  const distance = (hue) =>
    Math.min(Math.abs(hue - errorHue), 360 - Math.abs(hue - errorHue));

  const closest = Math.min(
    ...firstRunColours.flatMap((option) => {
      const tint = creatureTintFor(option.id);
      return ["#2A9BFF", "#24BEFF"].map((hex) =>
        distance(hueOf(tintColour(hex, tint))),
      );
    }),
  );

  assert.ok(closest >= 14, `the closest creature tone is ${closest.toFixed(0)}° from failure`);
});
