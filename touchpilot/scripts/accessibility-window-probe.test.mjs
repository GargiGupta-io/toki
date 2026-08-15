import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * What the accessibility probe is allowed to call a screen.
 *
 * Measured before these rules existed, on five running applications: three of
 * the five returned no window at all, and the probe's fallback walked the
 * application root -- whose first child is the menu bar. The model asked
 * "where is the button" was handed File, Edit and View as the entire screen,
 * deterministically, for every application parked on another Space.
 *
 * The probe is a Swift program carried as a string inside lib.rs, so these
 * tests read that string. They pin decisions, not syntax.
 */

const scriptsDirectory = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  path.join(scriptsDirectory, "..", "apps", "desktop", "src-tauri", "src", "lib.rs"),
  "utf8",
);
const probe = source.slice(
  source.indexOf("fn accessibility_swift_source()"),
  source.indexOf("fn collect_macos_accessibility_candidates"),
);

test("an empty window list is not taken at its word", () => {
  // kAXWindowsAttribute only lists windows on the current Space. Notes and
  // Claude answered zero windows while their focused window resolved fine.
  assert.match(probe, /kAXFocusedWindowAttribute/u);
  assert.match(probe, /kAXMainWindowAttribute/u);
});

test("the application root is never walked", () => {
  // The root's first child is the menu bar; walking it is how menus became
  // evidence. The walk starts from windows and nothing else.
  assert.doesNotMatch(probe, /visit\(root/u);
  assert.match(probe, /walk\(fromWindows/u);
});

test("menus are refused by role, whatever else goes wrong", () => {
  for (const role of ["AXMenuBar", "AXMenuBarItem", "AXMenu", "AXMenuItem"]) {
    assert.ok(probe.includes(`"${role}"`), `${role} is blocked`);
  }
  assert.match(probe, /menuRoles\.contains\(role\)/u);
});

test("no window is an answer, not a shrug", () => {
  // Zero candidates with a reason the caller can show. A list of menu titles
  // is a lie shaped like evidence.
  assert.match(probe, /no window is visible for/u);
});

test("the budget is spread across the window, not spent down one branch", () => {
  // Depth-first gave the whole 800-element budget to whichever branch came
  // first; a long document starved the sidebar and toolbar. Level by level
  // matches the question being asked: what is on this screen.
  assert.match(probe, /var queue: \[\(AXUIElement, Int\)\]/u);
  assert.match(probe, /while head < queue\.count/u);
});
