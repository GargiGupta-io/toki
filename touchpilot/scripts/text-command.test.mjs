import assert from "node:assert/strict";
import test from "node:test";

import {
  describeTypedCommand,
  maxTypedCommandLength,
  readTypedCommand,
} from "../apps/desktop/src/textCommand.ts";

/**
 * Typing is a second way in, not a second Toki.
 *
 * Whatever comes out of here becomes a pending command exactly as a finished
 * transcript does, so the only job is to make sure what arrives is a sentence
 * somebody meant rather than whatever a keyboard happened to produce.
 */

test("what was typed is what is sent", () => {
  assert.deepEqual(readTypedCommand("Open the settings"), {
    status: "ready",
    text: "Open the settings",
  });
});

test("whitespace a keyboard produced is not part of the command", () => {
  // A paste arrives with newlines and double spaces; none of it was meant.
  assert.deepEqual(readTypedCommand("  Click  the\n submit button \t"), {
    status: "ready",
    text: "Click the submit button",
  });
});

test("an empty field sends nothing and says nothing", () => {
  assert.equal(readTypedCommand("").status, "empty");
  assert.equal(readTypedCommand("   \n  ").status, "empty");
  // Pressing Enter on an empty box is not an error worth a message.
  assert.equal(describeTypedCommand(readTypedCommand("")), null);
});

test("a paste accident is refused before it costs a request", () => {
  const command = readTypedCommand("a".repeat(maxTypedCommandLength + 1));

  assert.equal(command.status, "too_long");
  assert.match(describeTypedCommand(command), /takes up to 400/u);
});

test("the longest real command still goes", () => {
  assert.equal(
    readTypedCommand("a".repeat(maxTypedCommandLength)).status,
    "ready",
  );
});
