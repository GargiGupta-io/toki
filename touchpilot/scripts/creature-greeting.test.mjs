import assert from "node:assert/strict";
import test from "node:test";

import {
  greetingFor,
  greetingPolicy,
} from "../apps/desktop/src/creatureGreeting.ts";

/**
 * Speaking first, and mostly not.
 *
 * Everything Toki has said until now has been an answer, which makes it a tool
 * that is very good at waiting. Speaking first is most of the difference -- and
 * the single fastest way to make software insufferable, so the rule is the
 * feature: only when it knows something the person does not, and never twice
 * about the same thing.
 */

const input = (over = {}) => ({
  awayMs: 60 * 60 * 1000,
  hour: 10,
  lastGoal: "the sign out button",
  alreadyGreeted: false,
  ...over,
});

test("an hour away is greeted, and the greeting carries what was being done", () => {
  const said = greetingFor(input());

  assert.match(said, /^Morning\./u);
  assert.match(said, /looking for the sign out button/u);
});

test("a glance away is not an absence", () => {
  // Below this somebody looked at their phone. Greeting that is the behaviour
  // that gets an assistant uninstalled.
  assert.equal(greetingFor(input({ awayMs: greetingPolicy.minimumAwayMs - 1 })), null);
});

test("the same absence is greeted once", () => {
  assert.equal(greetingFor(input({ alreadyGreeted: true })), null);
});

test("a long absence drops the detail rather than keeping score", () => {
  // "Last time you were looking for X" after four days is a fact about their
  // weekend, not about their work.
  const said = greetingFor(input({ awayMs: greetingPolicy.longAbsenceMs + 1 }));

  assert.match(said, /^Morning\.$/u);
});

test("the part of the day is the part they are in", () => {
  assert.match(greetingFor(input({ hour: 2, lastGoal: null })), /^Still up\./u);
  assert.match(greetingFor(input({ hour: 9, lastGoal: null })), /^Morning\./u);
  assert.match(greetingFor(input({ hour: 15, lastGoal: null })), /^Welcome back\./u);
  assert.match(greetingFor(input({ hour: 21, lastGoal: null })), /^Evening\./u);
});

test("a first run has nothing to remember and says so by omission", () => {
  const said = greetingFor(input({ lastGoal: null }));

  assert.equal(said, "Morning.");
  assert.doesNotMatch(said, /last time/iu);
});

test("what it says is never about the thing they can already see", () => {
  // "You are back" is not knowledge; they know. The greeting is built from the
  // gap, which is the part they were not here for.
  const said = greetingFor(input());

  assert.doesNotMatch(said, /you(\s|'re)+(are\s+)?back/iu);
});
