import { NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsError } from "@t3tools/contracts/vcs";
import * as Schema from "effect/Schema";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";

export const CheckpointDiffOperation = Schema.Literals([
  "CheckpointDiffQuery.getTurnDiff",
  "CheckpointDiffQuery.getFullThreadDiff",
  "CheckpointDiffQuery.getAuthoredDiff",
]);
export type CheckpointDiffOperation = typeof CheckpointDiffOperation.Type;

export class CheckpointDiffResultInvalidError extends Schema.TaggedError<CheckpointDiffResultInvalidError>()(
  "CheckpointDiffResultInvalidError",
  {
    operation: CheckpointDiffOperation,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    const result =
      this.operation === "CheckpointDiffQuery.getTurnDiff" ? "turn diff" : "full thread diff";
    return `Checkpoint invariant violation in ${this.operation}: Computed ${result} result does not satisfy contract schema.`;
  }
}

export class CheckpointThreadNotFoundError extends Schema.TaggedError<CheckpointThreadNotFoundError>()(
  "CheckpointThreadNotFoundError",
  {
    operation: CheckpointDiffOperation,
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Checkpoint invariant violation in ${this.operation}: Thread '${this.threadId}' not found.`;
  }
}

export class CheckpointWorkspacePathMissingError extends Schema.TaggedError<CheckpointWorkspacePathMissingError>()(
  "CheckpointWorkspacePathMissingError",
  {
    operation: CheckpointDiffOperation,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    const diff =
      this.operation === "CheckpointDiffQuery.getTurnDiff" ? "turn diff" : "full thread diff";
    return `Checkpoint invariant violation in ${this.operation}: Workspace path missing for thread '${this.threadId}' when computing ${diff}.`;
  }
}

export class CheckpointTurnRangeUnavailableError extends Schema.TaggedError<CheckpointTurnRangeUnavailableError>()(
  "CheckpointTurnRangeUnavailableError",
  {
    operation: CheckpointDiffOperation,
    threadId: ThreadId,
    requestedTurnCount: NonNegativeInt,
    availableTurnCount: NonNegativeInt,
  },
) {
  override get message(): string {
    return `Checkpoint unavailable for thread ${this.threadId} turn ${this.requestedTurnCount}: Turn diff range exceeds current turn count: requested ${this.requestedTurnCount}, current ${this.availableTurnCount}.`;
  }
}

export class CheckpointRefUnavailableError extends Schema.TaggedError<CheckpointRefUnavailableError>()(
  "CheckpointRefUnavailableError",
  {
    operation: CheckpointDiffOperation,
    threadId: ThreadId,
    turnCount: NonNegativeInt,
    checkpoint: Schema.Literals(["from", "to"]),
  },
) {
  override get message(): string {
    return `Checkpoint unavailable for thread ${this.threadId} turn ${this.turnCount}: Checkpoint ref is unavailable for turn ${this.turnCount}.`;
  }
}

const TurnProblem = Schema.Literals([
  "unknown",
  "running",
  "uncaptured",
  "missing",
  "error",
  "unrecorded_start",
  "after_end",
]);

/** Why an agent's range cannot use a turn, and what it can do instead. */
export function describeTurnProblem(turn: number, problem: typeof TurnProblem.Type): string {
  switch (problem) {
    case "unknown":
      return `Turn ${turn} does not exist or was rewound.`;
    case "running":
      return `Turn ${turn} is still running. Its changes are recorded when it ends.`;
    case "uncaptured":
      return `Turn ${turn} ended without a checkpoint. If that was moments ago, call again in a few seconds.`;
    case "missing":
      return `Turn ${turn} has no diff: the thread's folder is not a Git repository, or this is a side chat, which edits its parent thread's folder.`;
    case "error":
      return `Turn ${turn} could not be recorded, so no range can end there.`;
    case "unrecorded_start":
      return `The files as they were before turn ${turn} were not recorded. Another \`fromTurn\` may work.`;
    case "after_end":
      return `\`fromTurn\` ${turn} is after the last turn of the range.`;
  }
}

export class CheckpointTurnUnreadableError extends Schema.TaggedError<CheckpointTurnUnreadableError>()(
  "CheckpointTurnUnreadableError",
  {
    threadId: ThreadId,
    turn: NonNegativeInt,
    problem: TurnProblem,
    /** The thread's turns and their status, such as `1-3 ready, 4 running`. */
    turns: Schema.String,
  },
) {
  override get message(): string {
    return this.turns === ""
      ? "This thread has no turns yet."
      : `${describeTurnProblem(this.turn, this.problem)} Turns: ${this.turns}.`;
  }
}

export class CheckpointPathsUnmatchedError extends Schema.TaggedError<CheckpointPathsUnmatchedError>()(
  "CheckpointPathsUnmatchedError",
  {
    threadId: ThreadId,
    changedFiles: NonNegativeInt,
    /** The first few of them. */
    changedPaths: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    const more = this.changedFiles - this.changedPaths.length;
    return `No changed file matches \`paths\`. Pass files or folders relative to their repository. Changed: ${this.changedPaths.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
  }
}

export type CheckpointStoreError = VcsError;

export type CheckpointServiceError =
  | CheckpointStoreError
  | ProjectionRepositoryError
  | CheckpointDiffResultInvalidError
  | CheckpointThreadNotFoundError
  | CheckpointWorkspacePathMissingError
  | CheckpointTurnRangeUnavailableError
  | CheckpointRefUnavailableError;

export type CheckpointAuthoredDiffError =
  | CheckpointServiceError
  | CheckpointTurnUnreadableError
  | CheckpointPathsUnmatchedError;
