import * as Effect from "effect/Effect";

import * as JiraApi from "./JiraApi.ts";
import * as JiraIssueTracker from "./JiraIssueTracker.ts";

/**
 * The Jira tracker over its own API client. Needs the platform HttpClient, and the server's
 * `IssueTrackerHost` for the token and server address saved in Settings.
 */
export const make = JiraIssueTracker.make.pipe(
  Effect.provideServiceEffect(JiraApi.JiraApi, JiraApi.make),
);
