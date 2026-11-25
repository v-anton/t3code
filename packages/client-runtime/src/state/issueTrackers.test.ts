import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  boundIssueTrackerScopes,
  findIssueTrackerConnection,
  issueTrackerBindingFor,
  issueTrackerRows,
  issueTrackerScopeOptions,
  issueTrackerSummary,
} from "./issueTrackers.ts";

describe("issueTrackerScopeOptions", () => {
  it("offers no new team once the binding is full, and keeps bound ones removable", () => {
    const tracker = {
      tracker: IssueTrackerKind.make("linear"),
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
      connected: true,
      account: "demo",
      detail: null,
      scopes: [
        { key: "ENG", name: "Engineering" },
        { key: "OPS", name: "Operations" },
      ],
    };
    const full = [
      "ENG",
      ...Array.from({ length: MAX_ISSUE_TRACKER_ADDITIONAL_SCOPES }, (_, i) => `T${i}`),
    ];
    const options = issueTrackerScopeOptions(tracker, full);
    expect(options.find((scope) => scope.key === "OPS")?.addable).toBe(false);
    expect(options.find((scope) => scope.key === "ENG")?.addable).toBe(true);
    expect(options.find((scope) => scope.key === "T0")).toEqual({
      key: "T0",
      name: "T0",
      addable: true,
    });
    expect(issueTrackerScopeOptions(tracker, ["ENG"]).every((scope) => scope.addable)).toBe(true);
  });
});

describe("boundIssueTrackerScopes", () => {
  it("keeps each account's teams apart, and binds new picks with that account", () => {
    const tracker = IssueTrackerKind.make("linear");
    const second = { tracker, accountId: IssueTrackerAccountId.make("second") };
    const binding = issueTrackerBindingFor(second, [], ["ENG", "OPS"]) ?? undefined;
    expect(binding).toEqual({ ...second, scope: "ENG", additionalScopes: ["OPS"] });
    expect(boundIssueTrackerScopes(second, binding)).toEqual(["ENG", "OPS"]);
    expect(boundIssueTrackerScopes({ tracker }, binding)).toEqual([]);
  });
});

describe("issueTrackerSummary", () => {
  const jira = {
    tracker: IssueTrackerKind.make("jira"),
    displayName: "Jira",
    host: null,
    scopeNoun: "project",
    server: { label: "Server URL", placeholder: "https://jira.example.com" },
    credential: { label: "Personal access token", helpUrl: null },
    connected: false,
    account: null,
    detail: null,
    scopes: [],
  };

  it("asks a self-hosted tracker for its server and credential, and says what to bind", () => {
    expect(issueTrackerSummary(jira, {})).toBe(
      "Not connected. Add a server url and a personal access token to list its issues.",
    );
    const accountId = IssueTrackerAccountId.make("a");
    const connected = { ...jira, accountId, connected: true, account: "julius" };
    expect(issueTrackerSummary(connected, {})).toBe(
      "Connected as julius · no projects linked yet. Bind a Jira project to one of your projects to list its issues.",
    );
    const bound = { tracker: jira.tracker, accountId, scope: "PROJ" };
    expect(issueTrackerSummary(connected, { p1: bound } as never)).toBe(
      "Connected as julius · 1 project linked",
    );
  });
});

describe("issueTrackerRows", () => {
  const jira = {
    tracker: IssueTrackerKind.make("jira"),
    displayName: "Jira",
    host: null,
    scopeNoun: "project",
    credential: { label: "Personal access token", helpUrl: null },
    connected: false,
    account: null,
    detail: null,
    scopes: [],
  };

  it("names the lead row by its tracker, so connecting or disconnecting it keeps the row", () => {
    const disconnected = { trackers: [jira], bindings: {} };
    const connected = {
      trackers: [{ ...jira, accountId: IssueTrackerAccountId.make("u1"), connected: true }],
      bindings: {},
    };
    expect(issueTrackerRows(disconnected).map((row) => row.key)).toEqual(
      issueTrackerRows(connected).map((row) => row.key),
    );
    // Opening the lead's settings by tracker alone still lands on it after the account appears.
    expect(findIssueTrackerConnection(connected, "jira", undefined)).toBe(connected.trackers[0]);
    expect(findIssueTrackerConnection(disconnected, "jira", undefined)).toBe(jira);
  });

  it("finds an added account by its id and keeps it apart from the lead", () => {
    const lead = { ...jira, accountId: IssueTrackerAccountId.make("u1"), connected: true };
    const added = { ...jira, accountId: IssueTrackerAccountId.make("u2"), connected: true };
    const list = { trackers: [lead], accounts: [added], bindings: {} };
    expect(issueTrackerRows(list).map((row) => [row.lead, row.key])).toEqual([
      [true, "jira-lead"],
      [false, "jira-u2"],
    ]);
    expect(findIssueTrackerConnection(list, "jira", "u2")).toBe(added);
    expect(findIssueTrackerConnection(list, "jira", "gone")).toBeUndefined();
  });
});
