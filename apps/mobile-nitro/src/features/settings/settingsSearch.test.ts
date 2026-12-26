import { describe, expect, it } from "@effect/vitest";
import { mSource, msg } from "gt-i18n";

import { filterSettingsSections } from "./settingsSearch.ts";

const sections = [
  {
    title: "Connections",
    rows: [
      { id: "environments", title: "Environments", terms: ["servers", "pair", "tailscale"] },
      { id: "connect", title: "T3 Connect", terms: ["sign in"] },
    ],
  },
  {
    title: "Agents",
    rows: [
      {
        id: "memory",
        title: "Memory",
        terms: [msg({ context: "settings search keyword" })`remember`],
      },
    ],
  },
  {
    rows: [
      { id: "appearance", title: "Appearance", terms: ["theme", "dark mode"] },
      { id: "voice", title: "Voice", terms: ["microphone", "transcription model"] },
    ],
  },
];

describe("filterSettingsSections", () => {
  it("finds a page by a setting it holds and drops empty sections", () => {
    const result = filterSettingsSections(sections, "dark mode", mSource);
    expect(result.map((section) => section.rows.map((row) => row.id))).toEqual([["appearance"]]);
    expect(result[0]?.title).toBeUndefined();
  });

  it("finds a page by a translatable keyword", () => {
    const result = filterSettingsSections(sections, "remember", mSource);
    expect(result.flatMap((section) => section.rows.map((row) => row.id))).toEqual(["memory"]);
  });

  it("matches a section title", () => {
    const result = filterSettingsSections(sections, "connections", mSource);
    expect(result.flatMap((section) => section.rows.map((row) => row.id))).toEqual([
      "environments",
      "connect",
    ]);
  });
});
