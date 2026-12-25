import type { MemoryKind } from "@t3tools/contracts/memory";

const STOPWORDS = new Set(
  (
    "a an the is are was were be been being do does did how what when where which who why should " +
    "can could would will shall may might must to of in on at by for with from into about as if or " +
    "and not no but so that this these those it its my our your their i we you they me us here " +
    "there any all some run use get make"
  ).split(" "),
);

const TOKEN = /[\p{L}\p{N}_./:-]{2,}/gu;

const trimPunctuation = (token: string) => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/**
 * Appends the parts of each identifier or path, so the word index finds `resolveBillingZone` by
 * `billing`. The index keeps `.`, `_` and `-` inside tokens, so a word that ends a sentence is
 * appended without its full stop too.
 */
export function splitIdentifiers(text: string): string {
  const extras = new Set<string>();
  for (const [raw] of text.matchAll(TOKEN)) {
    const token = trimPunctuation(raw);
    if (token.length < 2) continue;
    if (token !== raw) extras.add(token.toLowerCase());
    const parts = token
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
      .split(/[\s_\-./:]+/u)
      .filter((part) => part.length >= 2);
    if (parts.length > 1) for (const part of parts) extras.add(part.toLowerCase());
  }
  return extras.size > 0 ? `${text} ${[...extras].join(" ")}` : text;
}

/** Trims to at most `maxLength` characters. A cut through an emoji stays valid Unicode. */
export const clipText = (text: string, maxLength: number): string =>
  text.trim().slice(0, maxLength).trimEnd().toWellFormed();

const distinctTokens = (text: string, minLength: number) => [
  ...new Set(
    Array.from(text.toLowerCase().matchAll(TOKEN), ([raw]) => trimPunctuation(raw)).filter(
      (token) => token.length >= minLength && !STOPWORDS.has(token),
    ),
  ),
];

export const extractSearchTerms = (query: string): ReadonlyArray<string> =>
  distinctTokens(splitIdentifiers(query), 2);

const MAX_TRIGRAM_SUBSTRINGS = 6;

/** The whole tokens of a query, to look up as substrings of titles and symbols. */
export const extractTrigramSubstrings = (query: string): ReadonlyArray<string> =>
  distinctTokens(query, 4).slice(0, MAX_TRIGRAM_SUBSTRINGS);

export const buildFtsOrQuery = (terms: ReadonlyArray<string>): string | null =>
  terms.length === 0 ? null : terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");

/** A project-relative directory without `./`, backslashes or outer slashes. Empty for the root. */
export function normalizePathPrefix(raw: string): string {
  const path = raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/{2,}/gu, "/")
    .replace(/^(?:\.?\/)+/u, "")
    .replace(/\/(?:\.?\/?)$/u, "");
  return path === "." ? "" : path;
}

export function isWithinPathPrefix(cwdPath: string | undefined, pathPrefix: string): boolean {
  if (cwdPath === undefined) return false;
  const prefix = normalizePathPrefix(pathPrefix);
  return `${normalizePathPrefix(cwdPath)}/`.startsWith(`${prefix}/`);
}

const DAY_MS = 86_400_000;
const RECENCY_HALF_LIFE_DAYS = 90;
const RECENCY_FLOOR = 0.65;

function scopeBoost(
  row: {
    readonly scopeType: string;
    readonly scopeKey: string;
    readonly pathPrefix: string | null;
  },
  scopeKey: string | undefined,
  cwdPath: string | undefined,
): number {
  if (scopeKey === undefined) return 1;
  if (row.scopeType === "global") return 1.05;
  if (row.scopeKey !== scopeKey) return 0;
  if (row.pathPrefix === null) return 1.35;
  return isWithinPathPrefix(cwdPath, row.pathPrefix) ? 2.6 : 0.85;
}

/** Ranks memories closer to the caller's directory, and newer ones, higher. 0 is out of scope. */
export function structuralBoost(
  row: {
    readonly scopeType: string;
    readonly scopeKey: string;
    readonly pathPrefix: string | null;
    readonly updatedAtMs: number;
  },
  scopeKey: string | undefined,
  cwdPath: string | undefined,
  nowMs: number,
): number {
  const ageDays = Math.max(0, (nowMs - row.updatedAtMs) / DAY_MS);
  const recency =
    RECENCY_FLOOR + (1 - RECENCY_FLOOR) * Math.exp(-Math.LN2 * (ageDays / RECENCY_HALF_LIFE_DAYS));
  return scopeBoost(row, scopeKey, cwdPath) * recency;
}

const simpleStem = (word: string): string => {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
};

/** The share of `terms` that `text` contains, allowing common inflections to match FTS5 Porter stems. */
export function termCoverage(terms: ReadonlyArray<string>, text: string): number {
  if (terms.length === 0) return 0;
  const searched = splitIdentifiers(text).toLowerCase();
  const words = new Set<string>();
  const stems = new Set<string>();
  for (const [raw] of searched.matchAll(TOKEN)) {
    const token = trimPunctuation(raw);
    if (token.length < 2) continue;
    words.add(token);
    stems.add(simpleStem(token));
  }
  const matched = terms.filter(
    (term) =>
      words.has(term) ||
      stems.has(simpleStem(term)) ||
      (term.length >= 6 && searched.includes(term)),
  ).length;
  return matched / terms.length;
}

const SIMILARITY_STOPWORDS = new Set("the and for with that this from use not run".split(" "));

const similarityTokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length >= 3 && !SIMILARITY_STOPWORDS.has(word)),
  );

export function jaccardSimilarity(a: string, b: string): number {
  const left = similarityTokens(a);
  const right = similarityTokens(b);
  const shared = left.intersection(right).size;
  const total = left.size + right.size - shared;
  return total === 0 ? 0 : shared / total;
}

const NEGATION_PATTERN =
  /\b(?:never|not|no|don't|dont|do\s+not|cannot|can't|cant|avoid|disable|disabled|off|false|forbid|forbidden|prohibit|prohibited|without)\b/iu;
const NUMBER_PATTERN = /\b\d+(?:\.\d+)?\b/gu;

const numericLiterals = (text: string) => new Set(text.match(NUMBER_PATTERN) ?? []);

/** True when two similar texts differ in numeric literals or negation polarity, so dedup must not fold them. */
export function hasConflictingFact(a: string, b: string): boolean {
  if (NEGATION_PATTERN.test(a) !== NEGATION_PATTERN.test(b)) return true;
  const left = numericLiterals(a);
  const right = numericLiterals(b);
  if (left.size === 0 && right.size === 0) return false;
  if (left.size !== right.size) return true;
  for (const value of left) {
    if (!right.has(value)) return true;
  }
  return false;
}

const TOPIC_SLUG_MAX_CHARS = 32;

export function toTopicSlug(title: string): string {
  const words = title
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
  let slug = "";
  for (const word of words) {
    const next = slug === "" ? word : `${slug}-${word}`;
    if (next.length > TOPIC_SLUG_MAX_CHARS) break;
    slug = next;
  }
  return slug === "" ? (words[0] ?? "").slice(0, TOPIC_SLUG_MAX_CHARS) : slug;
}

const LEADING_FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;
const HEADING = /^#{1,6}[ \t]+(.+?)[ \t#]*$/mu;
const INDEX_LINE = /^\s*(?:#.*|[-*]?\s*\[[^\]]*\]\([^)]*\).*)?$/u;

const NATIVE_KINDS: Readonly<Record<string, MemoryKind>> = {
  user: "preference",
  feedback: "preference",
  reference: "reference",
};

const clip = (text: string, maxChars: number) =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).trimEnd()}…`;

export interface NativeMemoryNote {
  readonly kind: MemoryKind;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
}

/**
 * Reads one Markdown file that Claude Code or Codex wrote as memory. A file that fits
 * `maxBodyChars` is one note. A longer one, such as Codex's `MEMORY.md`, is one note per section.
 * An index that only links to other files has none.
 */
export function parseNativeMemory(
  fileName: string,
  text: string,
  maxBodyChars: number,
): ReadonlyArray<NativeMemoryNote> {
  const frontmatter = LEADING_FRONTMATTER.exec(text);
  const field = (name: string) =>
    new RegExp(`^[ \\t]*${name}:[ \\t]*(.+?)[ \\t]*$`, "mu")
      .exec(frontmatter?.[1] ?? "")?.[1]
      ?.replace(/^(["'])(.*)\1$/u, "$2")
      .trim();
  const content = text.slice(frontmatter?.[0].length ?? 0).trim();
  if (/(?:^|[\\/])MEMORY\.md$/u.test(fileName)) {
    if (content.split("\n").every((line) => INDEX_LINE.test(line))) return [];
  }

  const kind = NATIVE_KINDS[field("type") ?? ""] ?? "fact";
  const baseName = (fileName.split(/[\\/]/u).at(-1) ?? fileName).replace(/\.md$/iu, "");
  const fileTitle = field("title") ?? field("name") ?? baseName;
  const whole = content.length <= maxBodyChars;
  return (whole ? [content] : content.split(/^(?=#{1,2}[ \t])/mu)).flatMap((section) => {
    const body = section.trim();
    const prose = body
      .split("\n")
      .map((line) => line.replace(/^[\s>*-]+/u, "").trim())
      .find((line) => line !== "" && !line.startsWith("#"));
    if (prose === undefined) return [];
    const heading = HEADING.exec(body)?.[1];
    return [
      {
        kind,
        title: clip(heading ?? fileTitle, 120),
        summary: clip((whole ? field("description") : undefined) ?? prose, 240),
        body,
      },
    ];
  });
}
