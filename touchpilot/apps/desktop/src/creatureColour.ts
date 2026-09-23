// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import { findColour, type FirstRunColourId } from "./firstRun";

/**
 * Making the chosen colour the creature's colour.
 *
 * The introduction asks somebody to pick a colour "to bring me to life", and
 * until now it painted a static mark and nothing else. The living creature read
 * a fixed table of seven blues, so the question was decorative -- which is worse
 * than not asking, because it is the first thing Toki ever asks for.
 *
 * **Rotated, not replaced.** The creature is not one colour. It has a tone for
 * resting, a brighter one for listening, a violet lean for thinking, and so on,
 * and those relationships are what make a glance at it informative. Overwriting
 * every state with one hex would flatten all of that into a blob that never
 * changes. So the whole family is turned by the angle between the default blue
 * and the chosen colour, and each state keeps its own saturation and lightness.
 *
 * **Hue only.** Turning saturation and lightness as well makes some choices
 * muddy and others fluorescent, because the four options do not sit at equal
 * distances from blue. Rotation alone keeps every state as vivid as it was
 * designed to be.
 *
 * Some colours are not the creature's mood at all: red means something failed,
 * amber that Toki is checking, teal that it has locked on. Those are meanings
 * rather than decoration, and rotating them would leave a green Toki reporting
 * failure in a green that looks like everything else. They are left alone.
 */

export type Rgb = { r: number; g: number; b: number };
export type Hsl = { h: number; s: number; l: number };

export function parseColour(value: string): Rgb | null {
  const hex = value.trim().replace(/^#/u, "");

  if (!/^[0-9a-f]{6}$/iu.test(hex)) {
    return null;
  }

  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

export function rgbToHsl({ r, g, b }: Rgb): Hsl {
  const red = r / 255;
  const green = g / 255;
  const blue = b / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  const span = max - min;

  if (span === 0) {
    return { h: 0, s: 0, l: lightness };
  }

  const saturation =
    lightness > 0.5 ? span / (2 - max - min) : span / (max + min);

  let hue: number;

  if (max === red) {
    hue = ((green - blue) / span + (green < blue ? 6 : 0)) / 6;
  } else if (max === green) {
    hue = ((blue - red) / span + 2) / 6;
  } else {
    hue = ((red - green) / span + 4) / 6;
  }

  return { h: hue * 360, s: saturation, l: lightness };
}

export function hslToRgb({ h, s, l }: Hsl): Rgb {
  if (s === 0) {
    const grey = Math.round(l * 255);
    return { r: grey, g: grey, b: grey };
  }

  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (((h % 360) + 360) % 360) / 360;

  const channel = (offset: number) => {
    let t = hue + offset;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };

  return {
    r: Math.round(channel(1 / 3) * 255),
    g: Math.round(channel(0) * 255),
    b: Math.round(channel(-1 / 3) * 255),
  };
}

function toHex({ r, g, b }: Rgb): string {
  const pair = (value: number) =>
    Math.max(0, Math.min(255, value)).toString(16).padStart(2, "0");

  return `#${pair(r)}${pair(g)}${pair(b)}`;
}

/**
 * How far to turn everything, for a given choice.
 *
 * Zero for blue, which is the default and the colour the creature was designed
 * in -- so somebody who skips the question, or picks the first option, gets
 * exactly what was drawn.
 */
/**
 * The colour the creature's own palette is written in.
 *
 * Every fill and shadow in the visual tables was picked against this blue, so
 * it is the thing a choice is measured *from* -- not the default choice, which
 * is now a pastel and therefore a real transform like any other. Keeping the
 * two apart is what lets the default option change the creature at all; when
 * they were the same value, choosing the default meant multiplying by one.
 */
export const creatureBaseHex = "#2A9BFF";

/**
 * How far a chosen colour moves the creature's whole palette.
 *
 * Hue alone was not enough. The creature is always on screen, over somebody
 * else's work, and a fully saturated blob is loud whatever hue it is -- so the
 * tint carries how vivid and how light the choice is as well, as ratios rather
 * than as absolutes. Each state keeps its own relationship to the others: a
 * listening creature stays brighter than a resting one, it is just that both
 * are softer.
 *
 * Bounded at both ends. Saturation cannot fall far enough to become grey,
 * because grey is what this interface uses for paused, and lightness cannot
 * rise far enough to vanish into a white document.
 */
export type CreatureTint = {
  hue: number;
  saturationScale: number;
  lightnessLift: number;
};

export const identityTint: CreatureTint = Object.freeze({
  hue: 0,
  saturationScale: 1,
  lightnessLift: 0,
});

/*
 * The rails, widened to let a chosen palette actually arrive.
 *
 * These began as taste enforced in code -- a saturation floor of 0.3 and a
 * lightness ceiling of 0.82, which quietly rewrote half of a sunset palette
 * into something nobody picked. A creature colour is the one thing in this app
 * that is purely the owner's call, and a bound that silently substitutes is
 * worse than one that admits what it costs.
 *
 * So they are set where something actually breaks rather than where something
 * looks unwise. Saturation stops just short of literal grey, because a
 * creature with no hue at all cannot be told from the paused state, which is
 * drained on purpose. Lightness stops just short of white, for the same reason
 * in the other direction. Everything between is a judgement, and the
 * judgement is the person's.
 */
const minimumSaturation = 0.1;
const maximumLightness = 0.9;
/**
 * The most a choice may lighten the palette.
 *
 * Clamping the *result* is not enough. The palest option lifts by 0.25, which
 * pushes resting and listening both into the ceiling and flattens them into
 * the same value -- and the difference between those two states is the thing a
 * glance at the creature reads. Limiting the lift keeps every state under the
 * ceiling, so the spread between them survives being softened.
 */
const maximumLightnessLift = 0.32;

export function creatureTintFor(colour: FirstRunColourId): CreatureTint {
  const from = parseColour(creatureBaseHex);
  const to = parseColour(findColour(colour).hex);

  if (from == null || to == null) {
    return identityTint;
  }

  const base = rgbToHsl(from);
  const chosen = rgbToHsl(to);

  return {
    hue: chosen.h - base.h,
    saturationScale: base.s === 0 ? 1 : chosen.s / base.s,
    lightnessLift: Math.min(maximumLightnessLift, chosen.l - base.l),
  };
}

export function isIdentityTint(tint: CreatureTint): boolean {
  return (
    tint.hue === 0 && tint.saturationScale === 1 && tint.lightnessLift === 0
  );
}

function tintHsl(hsl: Hsl, tint: CreatureTint): Hsl {
  return {
    h: hsl.h + tint.hue,
    s: Math.max(minimumSaturation, Math.min(1, hsl.s * tint.saturationScale)),
    l: Math.max(0, Math.min(maximumLightness, hsl.l + tint.lightnessLift)),
  };
}

/** Turn and soften one colour. */
export function tintColour(value: string, tint: CreatureTint): string {
  const rgb = parseColour(value);

  if (rgb == null || isIdentityTint(tint)) {
    return value;
  }

  const hsl = rgbToHsl(rgb);

  // A grey has no hue to turn and no colour to soften. Tinting one would
  // invent a colour where the design deliberately had none -- the paused
  // state, for instance.
  if (hsl.s === 0) {
    return value;
  }

  return toHex(hslToRgb(tintHsl(hsl, tint)));
}

/** Turn one colour by an angle, keeping how vivid and how light it is. */
export function rotateHue(value: string, degrees: number): string {
  const rgb = parseColour(value);

  if (rgb == null || degrees === 0) {
    return value;
  }

  const hsl = rgbToHsl(rgb);

  // A grey has no hue to turn. Rotating one would invent a colour where the
  // design deliberately had none -- the paused state, for instance.
  if (hsl.s === 0) {
    return value;
  }

  return toHex(hslToRgb({ ...hsl, h: hsl.h + degrees }));
}

/**
 * The same, for the `rgba(...)` strings the shadows are written in.
 *
 * Shadows carry the creature's colour too -- a blue creature casts a blue-black
 * shadow, and leaving them behind puts a blue halo under a green blob.
 */
export function tintRgba(value: string, tint: CreatureTint): string {
  const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)\s*(?:[,/]\s*([\d.]+))?\s*\)$/iu.exec(
    value.trim(),
  );

  if (match == null || isIdentityTint(tint)) {
    return value;
  }

  const rgb = {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
  };
  const hsl = rgbToHsl(rgb);

  if (hsl.s === 0) {
    return value;
  }

  const turned = hslToRgb(tintHsl(hsl, tint));
  const alpha = match[4];

  return alpha == null
    ? `rgb(${turned.r}, ${turned.g}, ${turned.b})`
    : `rgba(${turned.r}, ${turned.g}, ${turned.b}, ${alpha})`;
}

/**
 * States whose colour is a meaning, not a mood.
 *
 * Red is "that failed". Amber is "checking". Teal is "locked on". Somebody who
 * chose green still needs failure to look like failure, so these keep the
 * colours they were given.
 */
export const literalColourStates = Object.freeze(["error"] as const);

export function isLiteralColourState(state: string): boolean {
  return (literalColourStates as readonly string[]).includes(state);
}

export type ColourableVisual = {
  fillColor: string;
  shadowColor: string;
};

/**
 * Apply a choice to one state's colours.
 *
 * Returns the visual unchanged for the states that carry a meaning, and for
 * blue, where the rotation is zero.
 */
export function applyCreatureColour<T extends ColourableVisual>(
  visual: T,
  state: string,
  tint: CreatureTint,
): T {
  if (isIdentityTint(tint) || isLiteralColourState(state)) {
    return visual;
  }

  return {
    ...visual,
    fillColor: tintColour(visual.fillColor, tint),
    shadowColor: tintRgba(visual.shadowColor, tint),
  };
}
