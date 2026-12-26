import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import type { WorkflowQuestionChoice } from "../workflows.ts";
import * as Atom from "effect/reactivity/Atom";

/** A reason typed and not sent. A choice the server refuses without one opens it. */
export interface WorkflowReason {
  readonly for: string;
  readonly text: string;
}

/** Whether the choice the reason is for still waits for one. */
export const workflowReasonMissing = (
  reason: WorkflowReason,
  choices: ReadonlyArray<WorkflowQuestionChoice>,
) =>
  reason.text.trim() === "" &&
  choices.some((choice) => choice.value === reason.for && choice.requireReason);

const reasonAtoms = Atom.family((key: string) =>
  Atom.make<WorkflowReason | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`workflow-reason:${key}`),
  ),
);

/**
 * The reason for a question's answer, wherever the question is shown. A step asked again is a new
 * question, so what was typed for the last one does not follow.
 */
export const workflowReasonAtom = (
  environmentId: EnvironmentId,
  question: Pick<WorkflowQuestion, "runId" | "name" | "askedAt">,
) => reasonAtoms(JSON.stringify([environmentId, question.runId, question.name, question.askedAt]));
