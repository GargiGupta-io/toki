// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * A command somebody typed instead of said.
 *
 * The same words down the same pipeline: once this returns text, it becomes a
 * pending command exactly as a finished transcript does. Typing is a second way
 * in, not a second Toki -- so a room too loud to talk in, or a word speech
 * recognition keeps mangling, stops being a reason the app cannot be used.
 */

/**
 * The longest command that will be sent.
 *
 * Not a safety limit -- it is a sanity one. Anything past this is a paste
 * accident rather than an instruction, and sending it would spend a request to
 * be told so.
 */
export const maxTypedCommandLength = 400;

export type TypedCommand =
  | { status: "ready"; text: string }
  | { status: "empty" }
  | { status: "too_long"; length: number };

export function readTypedCommand(input: string): TypedCommand {
  // Collapsed, because a text field collects whatever a keyboard produced --
  // a stray newline from a paste, a double space, a trailing tab.
  const text = input.replace(/\s+/gu, " ").trim();

  if (text.length === 0) {
    return { status: "empty" };
  }

  if (text.length > maxTypedCommandLength) {
    return { status: "too_long", length: text.length };
  }

  return { status: "ready", text };
}

/** What to show under the field when it cannot be sent. */
export function describeTypedCommand(command: TypedCommand): string | null {
  if (command.status === "empty") {
    return null;
  }

  if (command.status === "too_long") {
    return `That is ${command.length} characters. Toki takes up to ${maxTypedCommandLength}.`;
  }

  return null;
}
