import { msg } from "gt-i18n";

export const OPTIONAL_NAVIGATION_ENTRIES = ["needsYou", "pullRequests", "issues", "usage"] as const;

export const NAVIGATION_ENTRY_LABELS = {
  needsYou: msg({ context: "the list of everything that waits on the user" })`Needs you`,
  pullRequests: msg("Pull requests"),
  issues: msg({ context: "sidebar link to the list of issues" })`Issues`,
  usage: msg("Usage"),
};
