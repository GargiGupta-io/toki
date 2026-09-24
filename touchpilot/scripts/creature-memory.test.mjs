import assert from "node:assert/strict";
import test from "node:test";

import {
  lastGoal,
  maxRememberedCommands,
  readCreatureMemory,
  recallAnswer,
  rememberCommand,
} from "../apps/desktop/src/creatureMemory.ts";

/**
 * Toki remembered nothing between sessions.
 *
 * Every question started from zero and quitting erased the fact that yesterday
 * happened, which is most of why it reads as a tool rather than as something
 * that is around. "Welcome back" is only worth saying by a thing that knows
 * there was a leaving.
 */

function fakeStorage(initial) {
  let value = initial ?? null;
  return {
    getItem: () => value,
    setItem: (_key, next) => {
      value = next;
    },
  };
}

const command = (over = {}) => ({
  goal: "Where do I sign out?",
  app: "Firefox",
  targetLabel: "Account",
  at: "2026-09-25T10:00:00.000Z",
  ...over,
});

test("what was asked survives being written and read back", () => {
  const storage = fakeStorage();
  rememberCommand(command(), storage);

  assert.equal(lastGoal(readCreatureMemory(storage)), "Where do I sign out?");
});

test("the most recent is the one a greeting would use", () => {
  const storage = fakeStorage();
  rememberCommand(command({ goal: "first" }), storage);
  rememberCommand(command({ goal: "second" }), storage);

  assert.equal(lastGoal(readCreatureMemory(storage)), "second");
});

test("it stays a handful, not a history of somebody's week", () => {
  // Enough to notice a question asked twice in one application, few enough
  // that this never becomes a record worth stealing.
  const storage = fakeStorage();
  for (let i = 0; i < maxRememberedCommands + 8; i += 1) {
    rememberCommand(command({ goal: `goal ${i}` }), storage);
  }

  assert.equal(readCreatureMemory(storage).commands.length, maxRememberedCommands);
});

test("a repeated question in the same application can be recognised", () => {
  const storage = fakeStorage();
  rememberCommand(command(), storage);
  const memory = readCreatureMemory(storage);

  assert.equal(recallAnswer(memory, "where do I sign out?", "Firefox")?.targetLabel, "Account");
  assert.equal(recallAnswer(memory, "Where do I sign out?", "Finder"), null, "a different app is a different question");
  assert.equal(recallAnswer(memory, "something else", "Firefox"), null);
});

test("an answer that found nothing is not recalled as an answer", () => {
  const storage = fakeStorage();
  rememberCommand(command({ targetLabel: null }), storage);

  assert.equal(recallAnswer(readCreatureMemory(storage), "Where do I sign out?", "Firefox"), null);
});

test("a corrupt store does not stop Toki starting", () => {
  // Read at launch. A half-written or hand-edited entry must cost nothing.
  assert.deepEqual(readCreatureMemory(fakeStorage("{not json")).commands, []);
  assert.deepEqual(
    readCreatureMemory(fakeStorage('{"version":1,"commands":[null,{"goal":""},{"goal":"kept","at":"x"}]}')).commands,
    [{ goal: "kept", at: "x" }],
  );
});

test("an empty question is not remembered", () => {
  const storage = fakeStorage();
  rememberCommand(command({ goal: "   " }), storage);

  assert.equal(readCreatureMemory(storage).commands.length, 0);
});

test("storage refusing to write is not a reason to fail", () => {
  const refusing = {
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    },
  };

  assert.doesNotThrow(() => rememberCommand(command(), refusing));
});
