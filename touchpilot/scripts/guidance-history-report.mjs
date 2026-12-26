// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * What the overlay's own history says, while the labelled examples are too few
 * to say anything.
 *
 * This is the weaker sibling of `label-report.mjs` and it is important not to
 * confuse them. The label report answers "when Toki was wrong, was the right
 * control ever on the list?", which is the question that decides what to build
 * next. It needs somebody to mark the control that should have won, and until
 * about thirty of those exist it reports noise.
 *
 * This report needs nobody. It reads the diagnostics history that the overlay
 * has been writing all along and answers two much smaller questions:
 *
 *   how often did Toki refuse rather than point at anything?
 *   when it did point, which kind of evidence won?
 *
 * The second one is worth having early. If almost every answer is anchored to
 * text scraped off the screen, the accessibility walk is not earning its
 * keep -- and that is a different project from a better prompt. It cannot tell
 * you whether a missing control was collected and passed over or never
 * collected at all, because the candidate pool is not in this file. Only the
 * labels carry that.
 */

export const defaultHistoryPath = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "app.toki.desktop",
  "diagnostics",
  "history.ndjson",
);

export function readHistoryRows(text) {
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
 * One row per answer, keeping the last state the overlay was left in.
 *
 * The history is a state log, not an answer log: it writes a row every time
 * anything on the overlay changes, so a single answer that sat on screen while
 * the user moved the pointer around appears hundreds of times. Counting rows
 * would weight whichever answer somebody stared at longest, which measures
 * nothing about the guidance.
 *
 * The trace id is the answer's identity, the same one the labels use.
 */
export function latestPerAnswer(rows) {
  const byTrace = new Map();

  for (const row of rows) {
    const guidance = row?.state?.guidance;

    if (guidance == null || typeof guidance !== "object") {
      continue;
    }

    const traceId = guidance.traceId;

    if (typeof traceId !== "string" || traceId.length === 0) {
      continue;
    }

    byTrace.set(traceId, { ...guidance, recordedAt: row.recordedAt ?? null });
  }

  return [...byTrace.values()];
}

/**
 * Which kind of evidence the chosen target came from, and nothing else about it.
 *
 * Deliberately returns a category and never the id it was derived from. A
 * target id is built from the control's own label, so it carries whatever was
 * on screen at the time -- one in the current history reads
 * `ax-search-results-<somebody>-gmail-com-gmail`. That is the user's inbox in a
 * filename-safe disguise, and it has no business in a report that gets pasted
 * into a terminal or an issue.
 */
export function evidenceSource(targetId) {
  if (typeof targetId !== "string" || targetId.length === 0) {
    return "none";
  }

  if (targetId.startsWith("ax-")) return "accessibility";
  if (targetId.startsWith("ocr-")) return "screen text";
  if (targetId.startsWith("dom-")) return "browser dom";
  if (targetId.startsWith("vision-")) return "model's own box";

  return "other";
}

const sourceOrder = [
  "accessibility",
  "screen text",
  "browser dom",
  "model's own box",
  "other",
];

export function summarise(answers) {
  const bySource = new Map(sourceOrder.map((name) => [name, 0]));
  const byProvider = new Map();

  let pointed = 0;
  let refused = 0;
  let providerErrors = 0;
  let earliest = null;
  let latest = null;

  for (const answer of answers) {
    const source = evidenceSource(answer.targetId);
    const provider = answer.providerName ?? "unknown";

    if (source === "none") {
      refused += 1;
    } else {
      pointed += 1;
      bySource.set(source, (bySource.get(source) ?? 0) + 1);
    }

    if (answer.providerError != null && answer.providerError !== "") {
      providerErrors += 1;
    }

    const seen = byProvider.get(provider) ?? { answers: 0, pointed: 0, errors: 0 };
    seen.answers += 1;
    if (source !== "none") seen.pointed += 1;
    if (answer.providerError != null && answer.providerError !== "") seen.errors += 1;
    byProvider.set(provider, seen);

    const at = answer.recordedAt;
    if (typeof at === "string" && at.length > 0) {
      if (earliest == null || at < earliest) earliest = at;
      if (latest == null || at > latest) latest = at;
    }
  }

  return {
    answers: answers.length,
    pointed,
    refused,
    providerErrors,
    bySource: sourceOrder
      .map((name) => [name, bySource.get(name) ?? 0])
      .filter(([, count]) => count > 0),
    byProvider: [...byProvider.entries()].sort((a, b) => b[1].answers - a[1].answers),
    earliest,
    latest,
  };
}

function percent(count, total) {
  if (total === 0) return "   -";
  return `${String(Math.round((count / total) * 100)).padStart(3)}%`;
}

function day(timestamp) {
  return typeof timestamp === "string" ? timestamp.slice(0, 10) : "unknown";
}

export function render(summary) {
  const lines = [];

  if (summary.answers === 0) {
    return [
      "No answers in the history file.",
      "",
      "Run a few commands with the app open, then try again.",
    ].join("\n");
  }

  lines.push(
    `${summary.answers} answers in the log, ${day(summary.earliest)} to ${day(summary.latest)}`,
  );
  lines.push(
    `  pointed at something  ${String(summary.pointed).padStart(4)}  ${percent(summary.pointed, summary.answers)}`,
  );
  lines.push(
    `  refused               ${String(summary.refused).padStart(4)}  ${percent(summary.refused, summary.answers)}`,
  );
  lines.push(
    `  carried an error      ${String(summary.providerErrors).padStart(4)}  ${percent(summary.providerErrors, summary.answers)}`,
  );
  lines.push("");

  if (summary.pointed === 0) {
    lines.push("Nothing was ever pointed at, so there is no evidence split.");
    return lines.join("\n");
  }

  lines.push("When Toki pointed at something, which evidence won?");

  for (const [source, count] of summary.bySource) {
    lines.push(
      `  ${source.padEnd(20)}  ${String(count).padStart(4)}  ${percent(count, summary.pointed)}`,
    );
  }

  lines.push("");
  lines.push("By provider, because the log spans several");

  // Widened to the longest name actually present. A fixed width was fine until
  // a provider turned out to be recorded as a whole URL.
  const providerWidth = summary.byProvider.reduce(
    (widest, [provider]) => Math.max(widest, provider.length),
    0,
  );

  for (const [provider, counts] of summary.byProvider) {
    const answered = counts.answers === 1 ? "answer " : "answers";
    const errored = counts.errors === 1 ? "error " : "errors";
    lines.push(
      `  ${provider.padEnd(providerWidth)}  ${String(counts.answers).padStart(4)} ${answered}  ${String(counts.pointed).padStart(4)} pointed  ${String(counts.errors).padStart(4)} ${errored}`,
    );
  }

  lines.push("");

  // Said out loud rather than left to be inferred. These rows were written
  // across weeks of changing code, so a single pooled percentage describes a
  // program that never existed.
  if (summary.byProvider.length > 1) {
    lines.push(
      `Spans ${summary.byProvider.length} providers and the code moved underneath them, so read the`,
    );
    lines.push("rows separately rather than the total.");
    lines.push("");
  }

  lines.push("This cannot say whether a missed control was collected and passed");
  lines.push("over or never collected at all. Only labels carry the pool, so");
  lines.push("label-report.mjs is still the one that decides what to build.");

  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2] ?? defaultHistoryPath;
  let text = "";

  try {
    text = readFileSync(file, "utf8");
  } catch {
    console.log(`No history file at ${file}`);
    console.log("");
    console.log("Open the app and run a command, then try again.");
    process.exit(0);
  }

  console.log(render(summarise(latestPerAnswer(readHistoryRows(text)))));
}
