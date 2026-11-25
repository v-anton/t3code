/**
 * Jira Data Center as an issue tracker. A scope is a project key (`PROJ`) and an issue key its
 * issue key (`PROJ-123`). A status is closed when its category is `done`; the states an issue can
 * move to are the transitions Jira offers it, so a move is a transition whose target is named.
 * People are addressed by login (`name`), the one handle Data Center takes on every write.
 */
import * as Effect from "effect/Effect";
import {
  type IssueActor,
  type IssueCapabilities,
  type IssueComment,
  type IssueEvent,
  type IssueState,
  type IssueStateCategory,
  type IssueViewerPermissions,
  type StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueInvolvementFilter,
  type StandaloneIssueTrackerApi,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import { normalizeJiraServerUrl, parseJiraIssueUrl } from "../shared/issueUrl.ts";
import * as JiraApi from "./JiraApi.ts";
import { markdownToWiki, wikiToMarkdown } from "./wikiMarkup.ts";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: JiraApi.KIND,
  displayName: "Jira",
  host: null,
  scopeNoun: "project",
  server: { label: "Server URL", placeholder: "https://jira.example.com" },
  credential: {
    label: "Personal access token",
    helpUrl:
      "https://confluence.atlassian.com/enterprise/using-personal-access-tokens-1026032365.html",
  },
};

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: true,
};

/** Everything granted: Jira refuses a write with a message, and a move is offered only if open. */
const VIEWER_PERMISSIONS: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: true,
};

const COMMENTS_PAGE = 50;
const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-[1-9]\d*$/;

/** Jira's status categories that close an issue; every other category leaves it open. */
const STATE_CATEGORY: Readonly<Record<string, IssueStateCategory>> = { done: "closed" };

/** `2026-07-01T10:00:00.000+0000` as the ISO offset the contract's readers parse. */
const isoDate = (value: string) => value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");

/** `PROJ-123`, or null for anything that is not a Jira issue key. */
function parseKey(key: string): string | null {
  return ISSUE_KEY.test(key.trim()) ? key.trim().toUpperCase() : null;
}

/** Resolutions that mean the work was done; any other closes the issue as not done. */
const COMPLETED_RESOLUTIONS = new Set(["done", "fixed", "resolved", "complete", "completed"]);

function toState(status: JiraApi.JiraStatus, resolution?: string | undefined): IssueState {
  return (STATE_CATEGORY[status.statusCategory.key] ?? "open") === "closed"
    ? {
        category: "closed",
        name: status.name,
        ...(resolution === undefined
          ? {}
          : {
              closeReason: COMPLETED_RESOLUTIONS.has(resolution.toLowerCase())
                ? "completed"
                : resolution,
            }),
      }
    : { category: "open", name: status.name };
}

/** The first value that says something: Jira sends `""` for a profile field nobody filled in. */
const firstPresent = (...values: ReadonlyArray<string | undefined>) =>
  values.find((value) => value !== undefined && value.trim() !== "");

/** The server's avatar routes need a browser session this client does not hold, so none is sent. */
function toActor(user: JiraApi.JiraUser | null | undefined): IssueActor | null {
  const login = user?.name ?? user?.key;
  if (user == null || login === undefined || login === "") return null;
  return { login, name: user.displayName ?? null, avatarUrl: null };
}

// shortcut: commentCount is 0 in listings, upgrade if a cheap count source appears
function toSummary(issue: JiraApi.JiraIssue, serverUrl: string): TrackerIssueSummary {
  const { fields } = issue;
  const state = toState(fields.status, fields.resolution?.name);
  return {
    key: issue.key,
    displayKey: issue.key,
    title: fields.summary,
    url: `${serverUrl}/browse/${issue.key}`,
    author: toActor(fields.creator ?? fields.reporter),
    state,
    createdAt: isoDate(fields.created),
    updatedAt: isoDate(fields.updated),
    closedAt:
      state.category === "closed" && fields.resolutiondate != null
        ? isoDate(fields.resolutiondate)
        : null,
    assignees: [toActor(fields.assignee)].flatMap((actor) => (actor === null ? [] : [actor])),
    labels: (fields.labels ?? []).map((name) => ({ name, color: null })),
    commentCount: 0,
  };
}

function toComment(comment: JiraApi.JiraComment, serverUrl: string, key: string): IssueComment {
  return {
    id: comment.id,
    author: toActor(comment.author),
    body: wikiToMarkdown(comment.body),
    createdAt: isoDate(comment.created),
    url: `${serverUrl}/browse/${key}?focusedCommentId=${comment.id}`,
  };
}

const words = (value: string | null | undefined) => (value ?? "").split(/\s+/).filter(Boolean);

/**
 * What changed on an issue, from its changelog. A history that sets a resolution closed the
 * issue and one that clears it reopened it; the status change beside it is that same event.
 * Fields with no event of their own are dropped.
 */
function toEvents(histories: ReadonlyArray<JiraApi.JiraChangelogHistory>): IssueEvent[] {
  const events: IssueEvent[] = [];
  for (const history of histories) {
    const actor = toActor(history.author);
    const createdAt = isoDate(history.created);
    const add = (kind: IssueEvent["kind"], detail: string | null | undefined, suffix: string) =>
      events.push({
        id: `${history.id}:${suffix}`,
        kind,
        actor,
        createdAt,
        detail: detail?.trim() ? detail : null,
      });
    const item = (field: string) => history.items.find((candidate) => candidate.field === field);
    const status = item("status");
    const resolution = item("resolution");
    if (resolution?.toString != null && resolution.fromString == null) {
      add("closed", status?.toString ?? resolution.toString, "state");
    } else if (resolution?.fromString != null && resolution.toString == null) {
      add("reopened", status?.toString, "state");
    } else if (status !== undefined) {
      add("state-changed", status.toString, "state");
    }
    const assignee = item("assignee");
    if (assignee?.toString != null) add("assigned", assignee.toString, "assigned");
    else if (assignee?.fromString != null) add("unassigned", assignee.fromString, "unassigned");
    const labels = item("labels");
    if (labels !== undefined) {
      const before = new Set(words(labels.fromString));
      const after = new Set(words(labels.toString));
      for (const label of after) if (!before.has(label)) add("labeled", label, `label+${label}`);
      for (const label of before) if (!after.has(label)) add("unlabeled", label, `label-${label}`);
    }
    const summary = item("summary");
    if (summary?.toString != null) add("renamed", summary.toString, "title");
  }
  return events;
}

/** A value as a JQL string literal. */
const jqlString = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/** Free text for `text ~`: Lucene's own operators escaped, then the literal itself. */
const jqlText = (value: string) => jqlString(value.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, "\\$&"));

function involvementClause(input: IssueInvolvementFilter): string | null {
  switch (input.involvement) {
    case "assigned":
      return "assignee = currentUser()";
    case "authored":
      return "reporter = currentUser()";
    // shortcut: mentioned is a text match on the login, upgrade if Jira offers a mention field
    case "mentioned":
      return `text ~ ${jqlText(`[~${input.viewer}]`)}`;
    case "all":
      return null;
  }
}

const failed = (operation: string, detail: string) =>
  new IssueTrackerError({ tracker: JiraApi.KIND, operation, reason: "failed", detail });

const notFound = (operation: string) =>
  new IssueTrackerError({
    tracker: JiraApi.KIND,
    operation,
    reason: "not-found",
    detail: "Jira has no issue by that key, or this account cannot see it.",
  });

export const make: Effect.Effect<StandaloneIssueTrackerApi, never, JiraApi.JiraApi> = Effect.gen(
  function* () {
    const jira = yield* JiraApi.JiraApi;

    const requireKey = (operation: string, key: string) => {
      const parsed = parseKey(key);
      return parsed === null ? Effect.fail(notFound(operation)) : Effect.succeed(parsed);
    };

    /**
     * The issue a write names, refused unless it sits in the bound project: a key that moved to
     * another project still resolves in Jira, and the write would land there.
     */
    const requireProjectIssue = Effect.fn("JiraIssueTracker.requireProjectIssue")(function* (
      operation: string,
      input: { readonly scope: string; readonly key: string },
    ) {
      const key = yield* requireKey(operation, input.key);
      const head = yield* jira.getIssueHead(key);
      const project = input.scope.trim().toUpperCase();
      if (head.fields.project.key.toUpperCase() !== project) {
        return yield* failed(
          operation,
          `${head.key} belongs to Jira project ${head.fields.project.key}, not ${project}.`,
        );
      }
      return head;
    });

    /** One assignee at most: a Jira issue has a single assignee. */
    const assigneeName = (operation: string, assignees: ReadonlyArray<string>) => {
      const [first, ...rest] = assignees;
      return rest.length > 0
        ? Effect.fail(failed(operation, "A Jira issue has one assignee at most."))
        : Effect.succeed(first ?? null);
    };

    const api: StandaloneIssueTrackerApi = {
      kind: JiraApi.KIND,
      capabilities: CAPABILITIES,
      standalone: DESCRIPTOR,
      parseIssueUrl: parseJiraIssueUrl,
      normalizeServerUrl: normalizeJiraServerUrl,

      probeCredential: Effect.fn("JiraIssueTracker.probeCredential")(function* (credential) {
        const [me, projects] = yield* Effect.all(
          [jira.myself(credential), jira.projects(credential)],
          { concurrency: 2 },
        );
        const server =
          credential.serverUrl === undefined ? null : normalizeJiraServerUrl(credential.serverUrl);
        return {
          account: firstPresent(me.displayName, me.name, me.key) ?? "Jira user",
          ...(server === null ? {} : { workspace: server.host }),
          scopes: projects
            .map((project) => ({ key: project.key, name: project.name }))
            .toSorted((a, b) => a.key.localeCompare(b.key)),
        };
      }),

      getViewer: () =>
        jira.myself().pipe(
          Effect.flatMap((me) => {
            const login = firstPresent(me.name, me.key);
            return login === undefined
              ? Effect.fail(failed("getViewer", "Jira did not name the signed-in account."))
              : Effect.succeed(login);
          }),
        ),

      listIssues: Effect.fn("JiraIssueTracker.listIssues")(function* (input) {
        const project = input.scope.trim().toUpperCase();
        const reference =
          input.query === undefined
            ? null
            : /^(?:([A-Za-z][A-Za-z0-9_]*)-|#)?(\d+)$/.exec(input.query.trim());
        const number = Number(reference?.[2]);
        const issueKey =
          reference !== null &&
          Number.isSafeInteger(number) &&
          number > 0 &&
          (reference[1] === undefined || reference[1].toUpperCase() === project)
            ? `${project}-${number}`
            : null;
        const clauses = [
          `project = ${jqlString(project)}`,
          ...(input.state === "all"
            ? []
            : [input.state === "closed" ? "statusCategory = Done" : "statusCategory != Done"]),
          ...[involvementClause(input)].flatMap((clause) => (clause === null ? [] : [clause])),
          ...(input.assignee === undefined ? [] : [`assignee = ${jqlString(input.assignee)}`]),
          ...(input.labels ?? []).map((label) => `labels = ${jqlString(label)}`),
          ...(input.query === undefined
            ? []
            : [
                issueKey === null
                  ? `text ~ ${jqlText(input.query)}`
                  : `(text ~ ${jqlText(input.query)} OR key = ${jqlString(issueKey)})`,
              ]),
        ];
        const cursor = Number(input.cursor ?? 0);
        const startAt = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
        const page = yield* jira.search({
          jql: `${clauses.join(" AND ")} ORDER BY ${input.sort === "created" ? "created" : "updated"} DESC`,
          startAt,
          maxResults: input.limit,
        });
        const serverUrl = yield* jira.serverUrl;
        const reached = startAt + page.issues.length;
        return {
          items: page.issues.map((issue) => toSummary(issue, serverUrl)),
          nextCursor: page.issues.length > 0 && reached < page.total ? String(reached) : null,
        };
      }),

      getIssue: Effect.fn("JiraIssueTracker.getIssue")(function* (input) {
        const key = yield* requireKey("getIssue", input.key);
        const [issue, comments, serverUrl, viewer] = yield* Effect.all(
          [
            jira.getIssue(key),
            jira.getComments({ key, startAt: 0, maxResults: COMMENTS_PAGE }),
            jira.serverUrl,
            jira.myself().pipe(
              Effect.map((me) => firstPresent(me.name, me.key) ?? null),
              Effect.orElseSucceed(() => null),
            ),
          ],
          { concurrency: 4 },
        );
        const { fields } = issue;
        const current = toState(fields.status, fields.resolution?.name);
        const moves = (issue.transitions ?? []).map((transition) => toState(transition.to));
        const states = [
          current,
          ...moves.filter(
            (state, index) =>
              state.name !== current.name &&
              moves.findIndex((other) => other.name === state.name) === index,
          ),
        ];
        return {
          ...toSummary(issue, serverUrl),
          commentCount: comments.total,
          body: wikiToMarkdown(fields.description ?? ""),
          viewer,
          viewerPermissions: VIEWER_PERMISSIONS,
          states,
          // Newest first on the wire; a page reads oldest first.
          comments: comments.comments
            .toReversed()
            .map((comment) => toComment(comment, serverUrl, key)),
          commentsCursor:
            comments.comments.length > 0 && comments.comments.length < comments.total
              ? String(comments.comments.length)
              : null,
          events: toEvents(issue.changelog?.histories ?? []),
          linkedPullRequests: [],
        };
      }),

      getIssueLink: Effect.fn("JiraIssueTracker.getIssueLink")(function* (input) {
        const key = yield* requireKey("getIssueLink", input.key);
        const [head, serverUrl] = yield* Effect.all([jira.getIssueHead(key), jira.serverUrl], {
          concurrency: 2,
        });
        return {
          title: head.fields.summary,
          url: `${serverUrl}/browse/${head.key}`,
          displayKey: head.key,
        };
      }),

      getComments: Effect.fn("JiraIssueTracker.getComments")(function* (input) {
        const key = yield* requireKey("getComments", input.key);
        const startAt = Number(input.cursor);
        if (!Number.isSafeInteger(startAt) || startAt < 0) {
          return yield* failed("getComments", "This comment page is not one Jira handed out.");
        }
        const [page, serverUrl] = yield* Effect.all(
          [jira.getComments({ key, startAt, maxResults: COMMENTS_PAGE }), jira.serverUrl],
          { concurrency: 2 },
        );
        const reached = startAt + page.comments.length;
        return {
          comments: page.comments.toReversed().map((comment) => toComment(comment, serverUrl, key)),
          nextCursor: page.comments.length > 0 && reached < page.total ? String(reached) : null,
        };
      }),

      create: Effect.fn("JiraIssueTracker.create")(function* (input) {
        const project = input.scope.trim().toUpperCase();
        const assignee = yield* assigneeName("create", input.assignees);
        const types = yield* jira.issueTypes(project);
        const issueType =
          types.find((type) => type.name === "Task" && type.subtask !== true) ??
          types.find((type) => type.subtask !== true);
        if (issueType === undefined) {
          return yield* failed(
            "create",
            `Jira project ${project} has no issue type to file under.`,
          );
        }
        const key = yield* jira.createIssue({
          project: { key: project },
          issuetype: { id: issueType.id },
          summary: input.title,
          description: markdownToWiki(input.body),
          labels: input.labels,
          ...(assignee === null ? {} : { assignee: { name: assignee } }),
        });
        const serverUrl = yield* jira.serverUrl;
        return { key, displayKey: key, url: `${serverUrl}/browse/${key}` };
      }),

      comment: Effect.fn("JiraIssueTracker.comment")(function* (input) {
        const head = yield* requireProjectIssue("comment", input);
        yield* jira.addComment(head.key, markdownToWiki(input.body));
      }),

      update: Effect.fn("JiraIssueTracker.update")(function* (input) {
        const head = yield* requireProjectIssue("update", input);
        const assignee =
          input.assignees === undefined
            ? undefined
            : yield* assigneeName("update", input.assignees);
        const fields = {
          ...(input.title === undefined ? {} : { summary: input.title }),
          ...(input.body === undefined ? {} : { description: markdownToWiki(input.body) }),
          ...(input.labels === undefined ? {} : { labels: input.labels }),
        };
        if (Object.keys(fields).length > 0) yield* jira.updateIssue(head.key, fields);
        // Assigning has a route of its own, for people who may assign without editing.
        if (assignee !== undefined) yield* jira.assign(head.key, assignee);
      }),

      setState: Effect.fn("JiraIssueTracker.setState")(function* (input) {
        const head = yield* requireProjectIssue("setState", input);
        if (head.fields.status.name === input.state) return;
        const transitions = yield* jira.transitions(head.key);
        const required = (transition: JiraApi.JiraTransition) =>
          Object.entries(transition.fields ?? {}).filter(
            ([, field]) => field.required === true && field.hasDefaultValue !== true,
          );
        const wanted = transitions
          .filter((transition) => transition.to.name === input.state)
          .toSorted((a, b) => required(a).length - required(b).length)[0];
        if (wanted === undefined) {
          return yield* failed(
            "setState",
            `This issue's workflow has no move to "${input.state}" from "${head.fields.status.name}".`,
          );
        }
        const missing = required(wanted);
        // shortcut: a required resolution is filled with the workflow's first, upgrade to ask for it
        const resolutionField = missing.find(([id]) => id === "resolution")?.[1];
        const resolution =
          resolutionField === undefined ? undefined : JiraApi.allowedNames(resolutionField)[0];
        const others = missing.filter(([id]) => id !== "resolution" || resolution === undefined);
        if (others.length > 0) {
          return yield* failed(
            "setState",
            `Moving to "${input.state}" asks for ${others.map(([id, field]) => field.name ?? id).join(", ")}, which Jira only collects in its own screen.`,
          );
        }
        yield* jira.transition({
          key: head.key,
          id: wanted.id,
          ...(resolution === undefined ? {} : { fields: { resolution: { name: resolution } } }),
        });
      }),

      listCandidates: Effect.fn("JiraIssueTracker.listCandidates")(function* (input) {
        const project = input.scope.trim().toUpperCase();
        const [users, labels] = yield* Effect.all(
          [
            jira.assignableUsers(project),
            // Suggestions are a convenience: the picker still works without them.
            jira.labelSuggestions.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
          ],
          { concurrency: 2 },
        );
        return {
          labels: labels.map((name) => ({ name, color: null, description: null })),
          assignees: users.flatMap((user) => {
            const actor = toActor(user);
            return actor === null ? [] : [{ ...actor, id: actor.login }];
          }),
          // Label suggestions are capped by Jira, and so is a page of assignable users.
          truncated: true,
        };
      }),
    };
    return api;
  },
);
