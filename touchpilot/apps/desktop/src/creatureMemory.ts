// Copyright (c) 2026 Gargi Gupta. All rights reserved.
// Source-available for evaluation only; see LICENSE at the repository root.
// Not open source: no redistribution, derivative works, or presenting as your own.

/**
 * What Toki remembers between one session and the next.
 *
 * Until now, nothing. Every question started from zero, and quitting erased
 * the fact that yesterday happened -- which is why it reads as a tool rather
 * than something that is around. "Welcome back" is only worth saying by a
 * thing that knows there was a leaving.
 *
 * Deliberately small. This is not a log of everything somebody did: it is the
 * few things that let Toki say something true about the last time, and later
 * let it answer a repeated question in a known application without asking the
 * screen again. A record kept beyond that is a liability sitting on somebody's
 * disk for no return.
 *
 * Kept in the same browser storage as the colour choice and the gesture
 * profile, which is shared across Toki's windows and survives a quit. Nothing
 * here leaves the machine.
 */

export const creatureMemoryStorageKey = "toki.memory.v1";

/**
 * How many are kept.
 *
 * Enough to notice a question being asked twice in the same application, and
 * few enough that this never becomes a history of somebody's week.
 */
export const maxRememberedCommands = 20;

export type RememberedCommand = {
  goal: string;
  /** Where it was asked. Null when the window could not be identified. */
  app: string | null;
  /** What Toki pointed at, when it found something. */
  targetLabel: string | null;
  at: string;
};

export type CreatureMemory = {
  version: 1;
  commands: RememberedCommand[];
};

const emptyMemory: CreatureMemory = { version: 1, commands: [] };

type ReadableStorage = Pick<Storage, "getItem">;
type WritableStorage = Pick<Storage, "setItem">;

export function readCreatureMemory(
  storage: ReadableStorage | null = globalThis.localStorage ?? null,
): CreatureMemory {
  try {
    const raw = storage?.getItem(creatureMemoryStorageKey);

    if (raw == null) {
      return emptyMemory;
    }

    const parsed = JSON.parse(raw) as Partial<CreatureMemory>;
    const commands = Array.isArray(parsed.commands) ? parsed.commands : [];

    return {
      version: 1,
      // Filtered rather than trusted: this is read at launch, and a half-written
      // or hand-edited entry must not stop Toki from starting.
      commands: commands.filter(
        (entry): entry is RememberedCommand =>
          entry != null &&
          typeof entry.goal === "string" &&
          entry.goal.length > 0 &&
          typeof entry.at === "string",
      ),
    };
  } catch {
    return emptyMemory;
  }
}

export function rememberCommand(
  command: RememberedCommand,
  storage: (ReadableStorage & WritableStorage) | null =
    globalThis.localStorage ?? null,
): CreatureMemory {
  const goal = command.goal.trim();

  if (goal.length === 0) {
    return readCreatureMemory(storage);
  }

  const existing = readCreatureMemory(storage);
  const next: CreatureMemory = {
    version: 1,
    commands: [{ ...command, goal }, ...existing.commands].slice(
      0,
      maxRememberedCommands,
    ),
  };

  try {
    storage?.setItem(creatureMemoryStorageKey, JSON.stringify(next));
  } catch {
    // Storage refused. Toki works for this session and forgets afterwards,
    // which is a better failure than refusing to answer.
  }

  return next;
}

/** The last thing asked, for a greeting that has something to say. */
export function lastGoal(memory: CreatureMemory): string | null {
  return memory.commands[0]?.goal ?? null;
}

/**
 * The last time this exact question was answered in this application.
 *
 * Not used to skip asking the screen -- a control moves, a window resizes, and
 * an answer from yesterday pointed at yesterday's pixels. It is here so that
 * repetition is *visible*: asking the same thing in the same place twice is
 * worth knowing about, whether the answer is reused or the ranking is nudged.
 */
export function recallAnswer(
  memory: CreatureMemory,
  goal: string,
  app: string | null,
): RememberedCommand | null {
  const wanted = goal.trim().toLowerCase();

  return (
    memory.commands.find(
      (entry) =>
        entry.goal.trim().toLowerCase() === wanted &&
        entry.app === app &&
        entry.targetLabel != null,
    ) ?? null
  );
}
