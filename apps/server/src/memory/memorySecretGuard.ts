import { entropy } from "@t3tools/shared/telemetryScrub";

const KNOWN_SECRETS: ReadonlyArray<{ readonly reason: string; readonly pattern: RegExp }> = [
  { reason: "a private key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/u },
  {
    reason: "a GitHub token",
    pattern: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/u,
  },
  {
    reason: "an API key",
    pattern:
      /(?<![A-Za-z0-9])(?:sk-(?:ant|proj|live|test|svcacct|or)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{32,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{30,}|hf_[A-Za-z0-9]{20,})/u,
  },
  { reason: "an AWS access key", pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}/u },
  {
    reason: "a Slack token",
    pattern:
      /(?<![A-Za-z0-9])(?:xox[abeprs]|xapp)-[A-Za-z0-9-]{10,}|hooks\.slack\.com\/services\/\w/u,
  },
  {
    reason: "an access token",
    pattern:
      /(?<![A-Za-z0-9])(?:npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/u,
  },
  {
    reason: "a URL with a password",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:(?![<$*{[])[^\s/@]+@/iu,
  },
  {
    reason: "a PIN",
    pattern: /\bpin(?:[ _-]?code)?["'\x60*]*\s*(?:\bis\b|[:=])\s*["'\x60]?\d{4,12}(?!\d|\.\d)/iu,
  },
];

const AUTHORIZATION =
  /\bauthorization["'\x60*]*\s*[:=]\s*["'\x60]?(?:bearer|basic)\s+([^\s"'\x60,;]{8,})|\bbearer\s+((?=[^\s"'\x60]*\d)[A-Za-z0-9._~+/=-]{12,})/giu;

const CREDENTIAL =
  /(?:password|passwd|passphrase|secret(?:[ _-]?key)?|(?:api|access|private)[ _-]?key|(?:access|refresh|auth)[ _-]?token)s?["'\x60*]*\s*(?:\b(?:is|are)\b|[:=]{1,2}>?)\s*["'\x60*]*([^\s"'\x60,;]{4,})/giu;

// What prose and code put after `password is` or `apiKey:` instead of the value itself.
const ENVIRONMENT_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u;
const PLACEHOLDERS: ReadonlyArray<RegExp> = [
  ENVIRONMENT_NAME,
  /^(?:[<{[(%].*|\*+|\$(?:[{(].*|[A-Z_][A-Z0-9_]*)|[~.]{0,2}\/.*)$/u,
  /^(?:x{3,}|\.{3,}|…|your[-_].*|example.*|redacted.*)$/iu,
  // A property path or a call.
  /^[A-Za-z_$]+(?:\??\.[A-Za-z_$]+)+$/u,
  /^[\w$.]+\(.*$/u,
  // A description, as in `is stored in Vault` or `is never logged`.
  /^[a-z-]+(?:ed|ing)$/iu,
];
const DESCRIPTIONS = new Set(
  (
    "true false null none undefined unset unknown string boolean number bytes text empty missing " +
    "required optional hidden shown valid invalid wrong correct opaque inherit different same part " +
    "available only never always also kept read sent built written taken found held with from that " +
    "this then when where what which used just both either neither about under over into your their " +
    "them they there here must should will cannot does"
  ).split(" "),
);

const isPlaceholder = (raw: string) => {
  const value = raw.replace(/[.!?)\]}:*]+$/u, "");
  return (
    value.length < 4 ||
    DESCRIPTIONS.has(value.toLowerCase()) ||
    PLACEHOLDERS.some((pattern) => pattern.test(value))
  );
};

const ADDRESS = /\bhttps?:\/\/[^\s?#"'\x60<>)]+/giu;
const LONG_RUN = /[A-Za-z0-9+/_=-]{32,}/gu;
const HASH_OR_UUID = /[0-9a-f]{7,}(?:-[0-9a-f]{4,})*/gu;
const WORDS = /[A-Z]?[a-z]{4,}|[A-Z]{4,}/gu;

// Paths and long names are mostly words, and a commit or content hash is not a secret.
const looksRandom = (run: string) => {
  const rest = run.replace(HASH_OR_UUID, "");
  const maxWordShare = run.includes("/") ? 0.4 : 0.5;
  return (
    rest.length >= 20 &&
    (rest.match(/\d/gu)?.length ?? 0) >= 2 &&
    entropy(rest) >= 4.2 &&
    (rest.match(WORDS)?.join("").length ?? 0) / rest.length < maxWordShare
  );
};

/**
 * Names the kind of secret a memory contains, or null when it contains none. The result never
 * quotes the text, so callers can show it to an agent.
 */
export function detectMemorySecret(fields: {
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly symbols?: ReadonlyArray<string>;
  readonly cues?: ReadonlyArray<string>;
}): string | null {
  const text = [
    fields.title,
    fields.summary,
    fields.body,
    ...(fields.symbols ?? []),
    ...(fields.cues ?? []),
  ].join("\n");
  const known = KNOWN_SECRETS.find(({ pattern }) => pattern.test(text));
  if (known !== undefined) return known.reason;
  for (const [, header, bearer] of text.matchAll(AUTHORIZATION)) {
    if (!isPlaceholder(header ?? bearer ?? "")) return "an authorization header";
  }
  for (const [, value = ""] of text.matchAll(CREDENTIAL)) {
    if (!isPlaceholder(value)) return "a password or key";
  }
  const runs = text.replaceAll(ADDRESS, " ").match(LONG_RUN) ?? [];
  return runs.some(looksRandom) ? "a long random value that looks like a key" : null;
}
