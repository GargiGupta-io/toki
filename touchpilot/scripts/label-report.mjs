// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * What the labelled examples say about where Toki is wrong.
 *
 * One number decides the next month of work, and it is not "how often is Toki
 * right". It is: when Toki is wrong, was the right control ever on the list?
 *
 * Three answers, three different projects:
 *
 *   sent, not chosen  The model had it and picked something else. A prompt,
 *                     an evidence-formatting, or a model problem.
 *   cut by the budget The walk found it and the slice of twenty dropped it.
 *                     A ranking problem, and the cheapest of the three.
 *   never collected   The accessibility walk and the OCR both missed it. No
 *                     model fixes this one, however good.
 *
 * Reported separately because the fixes share nothing. Guessing which one
 * dominates is what left the candidate budget at twenty while the walk got
 * four times deeper.
 */

export const defaultLabelPath = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "app.toki.desktop",
  "diagnostics",
  "guidance-labels.ndjson",
);

export function readLabels(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((row) => row != null);
}

/**
 * One row per answer, keeping the last judgement made about it.
 *
 * A verdict and a correction arrive as two rows for the same trace, and
 * somebody who changes their mind writes a third. Counting rows rather than
 * answers would weight the ones that were revised most heavily, which is
 * backwards -- those are the ones somebody was least sure about.
 *
 * A row with no trace id stands alone; there is nothing to match it against.
 */
export function latestPerAnswer(rows) {
  const byTrace = new Map();
  const untraced = [];

  for (const row of rows) {
    if (typeof row.traceId !== "string" || row.traceId.length === 0) {
      untraced.push(row);
      continue;
    }

    byTrace.set(row.traceId, row);
  }

  return [...byTrace.values(), ...untraced];
}

/** Which of the three failures a wrong answer was. */
export function classifyWrong(row) {
  const mark = row.shouldHaveChosen;

  if (mark == null) {
    // Judged wrong and never corrected. Real, and it counts nowhere.
    return "unmarked";
  }

  if (mark.kind === "not-offered") {
    return "never_collected";
  }

  const sent = (row.candidates ?? []).some(
    (candidate) => candidate.id === mark.candidateId,
  );

  return sent ? "sent_not_chosen" : "cut_by_budget";
}

/**
 * The same five bands the dial shows, kept in step with `describeScore`.
 *
 * Duplicated rather than imported because this script reads a file and has no
 * business loading a module full of `import.meta.env`. If the bands move in
 * one place they have to move in the other, which the test asserts.
 */
export function bandFor(score) {
  if (score === 0) return "no use at all";
  if (score < 25) return "mostly wrong";
  if (score < 50) return "wrong, but close";
  if (score < 75) return "partly right";
  if (score < 100) return "nearly right";
  return "exactly right";
}

export function summarise(rows) {
  const answers = latestPerAnswer(rows);
  const useful = answers.filter((row) => row.verdict === "useful");
  const wrong = answers.filter((row) => row.verdict === "wrong");
  const split = {
    sent_not_chosen: 0,
    cut_by_budget: 0,
    never_collected: 0,
    unmarked: 0,
  };

  for (const row of wrong) {
    split[classifyWrong(row)] += 1;
  }

  const byApp = new Map();

  for (const row of answers) {
    const app = row.context?.app ?? "unknown";
    const seen = byApp.get(app) ?? { useful: 0, wrong: 0 };
    seen[row.verdict === "useful" ? "useful" : "wrong"] += 1;
    byApp.set(app, seen);
  }

  /*
   * Only version-2 rows carry a score; the earlier ones were a button press.
   * Reported separately rather than defaulting the old ones to a number
   * nobody chose, which would put invented precision into the only figure
   * here that looks precise.
   */
  const scored = answers.filter((row) => typeof row.score === "number");
  const bands = new Map([
    ["no use at all", 0],
    ["mostly wrong", 0],
    ["wrong, but close", 0],
    ["partly right", 0],
    ["nearly right", 0],
    ["exactly right", 0],
  ]);

  for (const row of scored) {
    bands.set(bandFor(row.score), bands.get(bandFor(row.score)) + 1);
  }

  return {
    answers: answers.length,
    useful: useful.length,
    wrong: wrong.length,
    scored: scored.length,
    unscored: answers.length - scored.length,
    meanScore:
      scored.length === 0
        ? null
        : Math.round(scored.reduce((total, row) => total + row.score, 0) / scored.length),
    bands: [...bands.entries()].filter(([, count]) => count > 0),
    split,
    /** Only the marked ones. An unmarked row cannot vote on the split. */
    decided: split.sent_not_chosen + split.cut_by_budget + split.never_collected,
    byApp: [...byApp.entries()].sort((a, b) => b[1].useful + b[1].wrong - (a[1].useful + a[1].wrong)),
    notes: wrong.filter((row) => row.note != null).map((row) => ({
      app: row.context?.app ?? "unknown",
      goal: row.goal,
      note: row.note,
      kind: classifyWrong(row),
    })),
  };
}

const percent = (part, whole) =>
  whole === 0 ? "  — " : `${String(Math.round((part / whole) * 100)).padStart(3)}%`;

export function render(summary) {
  const lines = [];

  if (summary.answers === 0) {
    return [
      "No judgements yet.",
      "",
      "Expand the notch panel, run a command, and press useful or wrong.",
    ].join("\n");
  }

  lines.push(`${summary.answers} answers judged`);
  lines.push(
    `  useful ${String(summary.useful).padStart(4)}  ${percent(summary.useful, summary.answers)}`,
  );
  lines.push(
    `  wrong  ${String(summary.wrong).padStart(4)}  ${percent(summary.wrong, summary.answers)}`,
  );
  if (summary.scored > 0) {
    lines.push("");
    lines.push(`How right, on the dial (${summary.scored} of ${summary.answers} scored, mean ${summary.meanScore})`);

    for (const [band, count] of summary.bands) {
      lines.push(`  ${band.padEnd(18)} ${String(count).padStart(4)}  ${percent(count, summary.scored)}`);
    }

    if (summary.unscored > 0) {
      lines.push(`  ${String(summary.unscored).padStart(22)} judged before the dial existed, so unscored`);
    }
  }

  lines.push("");

  if (summary.wrong === 0) {
    lines.push("Nothing was judged wrong, so there is no split to report.");
    return lines.join("\n");
  }

  lines.push("Of the wrong answers, where was the right control?");
  lines.push(
    `  sent, not chosen   ${String(summary.split.sent_not_chosen).padStart(4)}  ${percent(summary.split.sent_not_chosen, summary.decided)}   prompt or model`,
  );
  lines.push(
    `  cut by the budget  ${String(summary.split.cut_by_budget).padStart(4)}  ${percent(summary.split.cut_by_budget, summary.decided)}   ranking`,
  );
  lines.push(
    `  never collected    ${String(summary.split.never_collected).padStart(4)}  ${percent(summary.split.never_collected, summary.decided)}   the probe or the OCR`,
  );

  if (summary.split.unmarked > 0) {
    lines.push(
      `  not corrected      ${String(summary.split.unmarked).padStart(4)}         counts nowhere`,
    );
  }

  lines.push("");

  // Stated rather than implied. A split computed from a handful of rows will
  // look decisive and mean nothing, and this is the number a month gets spent
  // on.
  if (summary.decided < 30) {
    lines.push(
      `Only ${summary.decided} corrected. Below about 30 this split is noise; keep labelling.`,
    );
    lines.push("");
  }

  lines.push("By application");

  for (const [app, counts] of summary.byApp) {
    lines.push(
      `  ${app.padEnd(22)} ${String(counts.useful).padStart(4)} useful  ${String(counts.wrong).padStart(4)} wrong`,
    );
  }

  if (summary.notes.length > 0) {
    lines.push("");
    lines.push("What was said");

    for (const note of summary.notes.slice(0, 20)) {
      lines.push(`  [${note.kind}] ${note.app}: ${note.goal}`);
      lines.push(`      ${note.note}`);
    }
  }

  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2] ?? defaultLabelPath;
  let text = "";

  try {
    text = readFileSync(file, "utf8");
  } catch {
    console.log(`No label file at ${file}`);
    console.log("");
    console.log("Expand the notch panel, run a command, and press useful or wrong.");
    process.exit(0);
  }

  console.log(render(summarise(readLabels(text))));
}
