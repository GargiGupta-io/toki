// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * Whether this build keeps labelled examples, decided when it is compiled.
 *
 * A module of its own so every window can ask without importing the others,
 * and so the comparison stays written out. Vite substitutes the literal for
 * `import.meta.env.VITE_*` at build time, which is what lets the whole feature
 * fold out of a release bundle -- an indirection through a function defeats
 * that, and so does reading it through another module's re-export.
 *
 * Not a setting. "Open Debug" is a permanent item in the tray menu of every
 * build and the notch panel is always on screen, so both surfaces this appears
 * in are reachable by anyone who downloads the app. Verified the only way that
 * means anything: building with the flag empty and finding no trace of the
 * controls, the event names, or the command in the bundle.
 *
 * Deliberately not imported by the pure modules the tests load directly. They
 * take the flag as an argument instead, because there is no `import.meta.env`
 * in a test runner and a module that throws on import is a worse problem than
 * the one this solves.
 */
export const labellingBuild =
  import.meta.env.VITE_TOKI_LABELLING === "1" ||
  import.meta.env.VITE_TOKI_LABELLING === "true";
