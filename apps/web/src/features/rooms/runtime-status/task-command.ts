import { isTeamHubWord, splitTeamHubCommand } from "./teamhub-command";

/**
 * A Meta's `teamhub task …` CLI call, read from the command it ran. The CLI
 * is our own program with fixed flags, so its argv is a structured record of
 * the Task operation, not prose.
 */
export interface TaskCommand {
  operation: "create" | "send" | "stop" | "check";
  /** The Task's title, from `task create --name` or an earlier step that created it. */
  name?: string;
  /** The message `task send` delivered. */
  message?: string;
  taskId?: string;
}

const OPERATIONS = new Set<TaskCommand["operation"]>([
  "create",
  "send",
  "stop",
  "check",
]);

export function parseTaskCommand(command: string): TaskCommand | undefined {
  for (const { words, body } of splitTeamHubCommand(command)) {
    const start = words.findIndex(
      (word, index) => isTeamHubWord(word) && words[index + 1] === "task",
    );
    if (start >= 0)
      return taskFromArgs(words.slice(start + 2), body ?? undefined);
  }
  return undefined;
}

function taskFromArgs(words: string[], body?: string): TaskCommand | undefined {
  const operation = words[0] as TaskCommand["operation"];
  if (!OPERATIONS.has(operation)) return undefined;
  const flags = new Map<string, string>();
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]!;
    if (!word.startsWith("--")) continue;
    const equals = word.indexOf("=");
    if (equals > 0) {
      flags.set(word.slice(0, equals), word.slice(equals + 1));
    } else if (
      index + 1 < words.length &&
      !words[index + 1]!.startsWith("--")
    ) {
      // A flag followed by another flag, such as --steer, takes no value.
      flags.set(word, words[index + 1]!);
      index += 1;
    }
  }
  const message =
    flags.get("--message") ??
    (flags.get("--message-file") === "-" ? body : undefined);
  return {
    operation,
    ...(flags.has("--name") ? { name: flags.get("--name") } : {}),
    ...(message === undefined ? {} : { message }),
    ...(flags.has("--task-id") ? { taskId: flags.get("--task-id") } : {}),
  };
}

/**
 * The Task a `task create` receipt names. The receipt is display text, so the
 * Task is found by TeamHub's ID format, never by the receipt's wording.
 */
export function createdTaskId(output: string | undefined) {
  return output?.match(/\bworkitem_[0-9a-f]{32}\b/)?.[0];
}
