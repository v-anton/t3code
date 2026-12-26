import type { MemoryDraftProblem } from "@t3tools/client-runtime/memory-form";
import type { MemoryKind, MemoryScope, NativeMemoryMode } from "@t3tools/contracts/memory";
import { msg, type Msg } from "gt-react";

export const MEMORY_KIND_LABELS: Readonly<Record<MemoryKind, string | Msg>> = {
  preference: msg({ context: "kind of memory" })`Preference`,
  decision: msg({ context: "kind of memory" })`Decision`,
  pitfall: msg({ context: "kind of memory" })`Pitfall`,
  fact: msg({ context: "kind of memory" })`Fact`,
  workflow: msg({ context: "kind of memory" })`Workflow`,
  reference: msg({ context: "kind of memory" })`Reference`,
};

export const MEMORY_SCOPE_LABELS: Readonly<Record<MemoryScope["type"], string | Msg>> = {
  project: msg({ context: "where a memory applies" })`One project`,
  path: msg({ context: "where a memory applies" })`One folder`,
  global: msg({ context: "where a memory applies" })`Every project`,
};

export const NATIVE_MEMORY_MODE_LABELS: Readonly<Record<NativeMemoryMode, string | Msg>> = {
  bridge: msg({ context: "what happens to an agent's own memory" })`Bridge to T3 Code`,
  coexist: msg({ context: "what happens to an agent's own memory" })`Keep separate`,
  "t3-authoritative": msg({ context: "what happens to an agent's own memory" })`Turn off`,
};

export function memoryDraftProblemCopy(problem: MemoryDraftProblem): string | Msg {
  if (problem.reason === "too_long")
    return msg`Use at most ${{ limit: problem.limit }} characters.`;
  if (problem.reason === "too_many") return msg`Use at most ${{ limit: problem.limit }} entries.`;
  if (problem.field === "title") return msg("Enter a title.");
  if (problem.field === "summary") return msg("Enter a summary.");
  return msg("Enter a folder of this project, such as apps/web.");
}
