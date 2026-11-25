import { describe, expect, it } from "@effect/vitest";

import { parseJiraIssueUrl } from "./issueUrl.ts";

describe("parseJiraIssueUrl", () => {
  it("names the server a link points at, context path and port included", () => {
    expect(parseJiraIssueUrl(new URL("https://Jira.Corp/browse/PROJ-12"))).toEqual({
      host: "jira.corp",
      workspace: "jira.corp",
      scope: "PROJ",
      key: "PROJ-12",
    });
    expect(parseJiraIssueUrl(new URL("http://jira.corp:8080/Jira/browse/AB_1-3/"))).toMatchObject({
      workspace: "jira.corp:8080/jira",
      scope: "AB_1",
      key: "AB_1-3",
    });
  });

  it("leaves anything that is not an issue page alone", () => {
    for (const url of [
      "https://jira.corp/browse/PROJ",
      "https://jira.corp/browse/proj-1",
      "https://jira.corp/browse/PROJ-0",
      "https://jira.corp/projects/PROJ/issues/PROJ-1",
      "https://jira.corp/browse/PROJ-1/extra",
      "ftp://jira.corp/browse/PROJ-1",
    ]) {
      expect(parseJiraIssueUrl(new URL(url))).toBeNull();
    }
  });
});
