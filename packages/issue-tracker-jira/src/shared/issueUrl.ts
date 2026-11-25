import { IssueTrackerKind } from "@t3tools/contracts";

export const JIRA_KIND = IssueTrackerKind.make("jira");

const ISSUE_KEY = /^([A-Z][A-Z0-9_]*)-[1-9][0-9]*$/;

/**
 * `<server>/browse/<PROJ>-<n>` on any http(s) server, keeping the server it names. The server's
 * context path, if any, is everything before `/browse/`; the workspace and host are that address
 * in lower case, which is how a connected account's server is filed.
 */
export function parseJiraIssueUrl(url: URL) {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const match = /^(.*)\/browse\/([^/]+)\/?$/.exec(url.pathname);
  const key = match?.[2];
  const scope = key === undefined ? undefined : ISSUE_KEY.exec(key)?.[1];
  if (match === null || key === undefined || scope === undefined) return null;
  const workspace = `${url.host}${match[1]}`.toLowerCase();
  return { host: workspace, workspace, scope, key };
}

/**
 * The address a user typed for their Jira server: http or https only, no credentials, query or
 * fragment, and no trailing slash. The context path keeps its case for requests; `host` is the
 * lower-case `host[:port][/context]` its issues are filed under.
 */
export function normalizeJiraServerUrl(raw: string) {
  const text = raw.trim();
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  const path = url.pathname.replace(/\/+$/, "");
  return {
    serverUrl: `${url.protocol}//${url.host}${path}`,
    host: `${url.host}${path}`.toLowerCase(),
  };
}
