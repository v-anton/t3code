import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_MEMORY_DAILY_EXTRACT_CAP,
  MEMORY_LIMITS,
  type MemoryKind,
  type MemoryRecord,
  type MemorySaveRpcInput,
  type MemoryScope,
  type MemoryUpdateRpcInput,
} from "@t3tools/contracts/memory";

/** A memory as the user types it. Symbols and cues are lists separated by commas. */
export interface MemoryDraft {
  readonly scopeType: MemoryScope["type"];
  readonly pathPrefix: string;
  readonly kind: MemoryKind;
  readonly title: string;
  readonly summary: string;
  /** Left blank, the summary is all there is to know. */
  readonly body: string;
  readonly symbols: string;
  readonly cues: string;
  readonly pinned: boolean;
}

export const newMemoryDraft = (scopeType: MemoryScope["type"]): MemoryDraft => ({
  scopeType,
  pathPrefix: "",
  kind: "preference",
  title: "",
  summary: "",
  body: "",
  symbols: "",
  cues: "",
  pinned: false,
});

export const memoryDraftOf = (memory: MemoryRecord): MemoryDraft => ({
  scopeType: memory.scope.type,
  pathPrefix: memory.scope.type === "path" ? memory.scope.pathPrefix : "",
  kind: memory.kind,
  title: memory.title,
  summary: memory.summary,
  body: memory.body === memory.summary ? "" : memory.body,
  symbols: memory.symbols.join(", "),
  cues: memory.cues.join(", "),
  pinned: memory.pinned,
});

const terms = (text: string) => [
  ...new Set(
    text
      .split(/[,\n]/u)
      .map((term) => term.trim())
      .filter(Boolean),
  ),
];

export type MemoryDraftProblem =
  | {
      readonly field: "title" | "summary" | "pathPrefix";
      readonly reason: "empty";
    }
  | {
      readonly field: "title" | "summary" | "body";
      readonly reason: "too_long";
      readonly limit: number;
    }
  | {
      readonly field: "symbols" | "cues";
      readonly reason: "too_many";
      readonly limit: number;
    };

/** The first field that keeps a draft from being saved. */
export function memoryDraftProblem(draft: MemoryDraft): MemoryDraftProblem | undefined {
  if (draft.scopeType === "path" && draft.pathPrefix.trim() === "") {
    return { field: "pathPrefix", reason: "empty" };
  }
  for (const field of ["title", "summary"] as const) {
    if (draft[field].trim() === "") return { field, reason: "empty" };
  }
  for (const field of ["title", "summary", "body"] as const) {
    const limit = MEMORY_LIMITS[field];
    if (draft[field].trim().length > limit) return { field, reason: "too_long", limit };
  }
  for (const field of ["symbols", "cues"] as const) {
    const limit = MEMORY_LIMITS.terms;
    if (terms(draft[field]).length > limit) return { field, reason: "too_many", limit };
  }
  return undefined;
}

const savedText = ({ title, summary, body }: MemoryDraft) => ({
  title: title.trim(),
  summary: summary.trim(),
  body: body.trim() || summary.trim(),
});

/** A project's and a folder's memory need the project; without one the memory is global. */
export function memorySaveInput(
  draft: MemoryDraft,
  projectId: ProjectId | null,
): MemorySaveRpcInput {
  const fields = {
    ...savedText(draft),
    kind: draft.kind,
    symbols: terms(draft.symbols),
    cues: terms(draft.cues),
    pinned: draft.pinned,
  };
  if (projectId === null || draft.scopeType === "global") {
    return { ...fields, scope: { type: "global" } };
  }
  return draft.scopeType === "path"
    ? { ...fields, projectId, scopeType: "path", pathPrefix: draft.pathPrefix.trim() }
    : { ...fields, projectId, scopeType: "project" };
}

/** Only what changed, so an untouched symbol that holds a comma is not split. */
export function memoryUpdateInput(draft: MemoryDraft, memory: MemoryRecord): MemoryUpdateRpcInput {
  const before = memoryDraftOf(memory);
  const text = savedText(draft);
  return {
    id: memory.id,
    ...(text.title === memory.title ? {} : { title: text.title }),
    ...(text.summary === memory.summary ? {} : { summary: text.summary }),
    ...(text.body === memory.body ? {} : { body: text.body }),
    ...(draft.kind === memory.kind ? {} : { kind: draft.kind }),
    ...(draft.pinned === memory.pinned ? {} : { pinned: draft.pinned }),
    ...(draft.symbols === before.symbols ? {} : { symbols: terms(draft.symbols) }),
    ...(draft.cues === before.cues ? {} : { cues: terms(draft.cues) }),
    // Someone who edited a memory has read it.
    ...(memory.reviewedAt === null ? { reviewed: true } : {}),
  };
}

/** A typed daily auto-capture limit, lowered to the most a settings page offers. */
export function parseMemoryDailyLimit(text: string): number | null {
  const digits = text.trim();
  return /^\d+$/u.test(digits) ? Math.min(Number(digits), MAX_MEMORY_DAILY_EXTRACT_CAP) : null;
}
