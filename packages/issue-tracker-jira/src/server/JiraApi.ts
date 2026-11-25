/**
 * Jira Data Center's REST API v2 as a typed client: each response is decoded here. A request
 * never follows a redirect, so the token stays on the server it was saved for.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { JIRA_KIND } from "../shared/issueUrl.ts";

export const KIND = JIRA_KIND;

const TIMEOUT = Duration.seconds(30);
const NO_REDIRECT: RequestInit = { redirect: "manual" };
const MAX_DETAIL = 300;

const OptionalNullable = <S extends Schema.Top>(schema: S) =>
  Schema.optional(Schema.NullOr(schema));

const User = Schema.Struct({
  name: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  avatarUrls: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type JiraUser = typeof User.Type;

const Status = Schema.Struct({
  name: Schema.String,
  statusCategory: Schema.Struct({ key: Schema.String }),
});
export type JiraStatus = typeof Status.Type;

const Resolution = Schema.Struct({ name: Schema.String });

const TransitionField = Schema.Struct({
  required: Schema.optional(Schema.Boolean),
  hasDefaultValue: Schema.optional(Schema.Boolean),
  name: Schema.optional(Schema.String),
  // Jira's untyped `List<Object>`: any field on the screen, plugins' included, may send null,
  // strings or objects here, so only a name that is a string is read, by `allowedNames`.
  allowedValues: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});

/** The names among a transition field's allowed values; values that carry none are skipped. */
export function allowedNames(field: typeof TransitionField.Type): ReadonlyArray<string> {
  return (field.allowedValues ?? []).flatMap((value) =>
    typeof value === "object" && value !== null && "name" in value && typeof value.name === "string"
      ? [value.name]
      : [],
  );
}

const Transition = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  to: Status,
  fields: Schema.optional(Schema.Record(Schema.String, TransitionField)),
});
export type JiraTransition = typeof Transition.Type;

const ChangelogItem = Schema.Struct({
  field: Schema.String,
  fromString: OptionalNullable(Schema.String),
  toString: OptionalNullable(Schema.String),
});

const ChangelogHistory = Schema.Struct({
  id: Schema.String,
  created: Schema.String,
  author: OptionalNullable(User),
  items: Schema.Array(ChangelogItem),
});
export type JiraChangelogHistory = typeof ChangelogHistory.Type;

const IssueFields = Schema.Struct({
  summary: Schema.String,
  status: Status,
  resolution: OptionalNullable(Resolution),
  resolutiondate: OptionalNullable(Schema.String),
  created: Schema.String,
  updated: Schema.String,
  creator: OptionalNullable(User),
  reporter: OptionalNullable(User),
  assignee: OptionalNullable(User),
  labels: Schema.optional(Schema.Array(Schema.String)),
  description: OptionalNullable(Schema.String),
});

const Issue = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  fields: IssueFields,
  transitions: Schema.optional(Schema.Array(Transition)),
  changelog: Schema.optional(Schema.Struct({ histories: Schema.Array(ChangelogHistory) })),
});
export type JiraIssue = typeof Issue.Type;

const IssueHead = Schema.Struct({
  key: Schema.String,
  fields: Schema.Struct({
    summary: Schema.String,
    status: Status,
    project: Schema.Struct({ key: Schema.String }),
  }),
});
export type JiraIssueHead = typeof IssueHead.Type;

const SearchPage = Schema.Struct({
  total: Schema.Number,
  issues: Schema.Array(Issue),
});

const Comment = Schema.Struct({
  id: Schema.String,
  author: OptionalNullable(User),
  body: Schema.String,
  created: Schema.String,
});
export type JiraComment = typeof Comment.Type;

const CommentPage = Schema.Struct({
  total: Schema.Number,
  comments: Schema.Array(Comment),
});

const Projects = Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.String }));

const IssueType = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  subtask: Schema.optional(Schema.Boolean),
});
export type JiraIssueType = typeof IssueType.Type;

/** DC answers `values`; the same route on Jira Cloud answers `issueTypes`. */
const IssueTypes = Schema.Struct({
  values: Schema.optional(Schema.Array(IssueType)),
  issueTypes: Schema.optional(Schema.Array(IssueType)),
});

const Created = Schema.Struct({ key: Schema.String });
const Transitions = Schema.Struct({ transitions: Schema.Array(Transition) });
const Users = Schema.Array(User);
const LabelSuggestions = Schema.Struct({
  results: Schema.optional(Schema.Array(Schema.Struct({ value: Schema.String }))),
});

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({
    errorMessages: Schema.optional(Schema.Array(Schema.String)),
    errors: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

const SUMMARY_FIELDS = [
  "summary",
  "status",
  "resolution",
  "resolutiondate",
  "created",
  "updated",
  "creator",
  "reporter",
  "assignee",
  "labels",
];

export class JiraApi extends Context.Service<
  JiraApi,
  {
    /** The address of the server the stored account is connected to, for building issue links. */
    readonly serverUrl: Effect.Effect<string, IssueTrackerError>;
    /** Who a credential is. Takes the credential so it can vet a new one. */
    readonly myself: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<JiraUser, IssueTrackerError>;
    /** The projects a credential can browse. */
    readonly projects: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<typeof Projects.Type, IssueTrackerError>;
    readonly search: (input: {
      readonly jql: string;
      readonly startAt: number;
      readonly maxResults: number;
    }) => Effect.Effect<
      { readonly issues: ReadonlyArray<JiraIssue>; readonly total: number },
      IssueTrackerError
    >;
    /** The issue with the transitions open to the viewer and its whole changelog. */
    readonly getIssue: (key: string) => Effect.Effect<JiraIssue, IssueTrackerError>;
    /** The issue's title, status and project: enough to name it and to prove where it lives. */
    readonly getIssueHead: (key: string) => Effect.Effect<JiraIssueHead, IssueTrackerError>;
    /** Newest first; `startAt` counts from the newest. */
    readonly getComments: (input: {
      readonly key: string;
      readonly startAt: number;
      readonly maxResults: number;
    }) => Effect.Effect<
      { readonly comments: ReadonlyArray<JiraComment>; readonly total: number },
      IssueTrackerError
    >;
    /** The moves open to the viewer, with the fields each asks for. */
    readonly transitions: (
      key: string,
    ) => Effect.Effect<ReadonlyArray<JiraTransition>, IssueTrackerError>;
    readonly issueTypes: (
      project: string,
    ) => Effect.Effect<ReadonlyArray<JiraIssueType>, IssueTrackerError>;
    readonly createIssue: (
      fields: Record<string, unknown>,
    ) => Effect.Effect<string, IssueTrackerError>;
    readonly updateIssue: (
      key: string,
      fields: Record<string, unknown>,
    ) => Effect.Effect<void, IssueTrackerError>;
    /** A null name unassigns. */
    readonly assign: (key: string, name: string | null) => Effect.Effect<void, IssueTrackerError>;
    readonly addComment: (key: string, body: string) => Effect.Effect<void, IssueTrackerError>;
    readonly transition: (input: {
      readonly key: string;
      readonly id: string;
      readonly fields?: Record<string, unknown> | undefined;
    }) => Effect.Effect<void, IssueTrackerError>;
    readonly assignableUsers: (
      project: string,
    ) => Effect.Effect<ReadonlyArray<JiraUser>, IssueTrackerError>;
    readonly labelSuggestions: Effect.Effect<ReadonlyArray<string>, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-jira/server/JiraApi") {}

const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

/** Jira writes its messages for people: `errorMessages` for the request, `errors` per field. */
function jiraMessage(text: string): string | undefined {
  const body = Option.getOrUndefined(decodeErrorBody(text));
  const line = [
    ...(body?.errorMessages ?? []),
    ...Object.entries(body?.errors ?? {}).map(([field, message]) => `${field}: ${message}`),
  ]
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
  if (line === "") return undefined;
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL)}…` : line;
}

const SIGNED_OUT_REASONS = ["authentication_denied", "authenticated_failed", "out"];

interface Reply {
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

/**
 * The server address a redirect names. The redirect points at the route that was asked for, so
 * the address is what comes before `/rest/api/2`; without one, only the origin is trusted.
 */
function movedTo(requestUrl: string, location: string | undefined): string {
  const target = location === undefined || !URL.canParse(location, requestUrl) ? null : location;
  if (target === null) return "another address";
  const url = new URL(target, requestUrl);
  const at = url.pathname.indexOf("/rest/api/2");
  const address = at === -1 ? url.origin : `${url.origin}${url.pathname.slice(0, at)}`;
  return address.length > MAX_DETAIL ? `${address.slice(0, MAX_DETAIL)}…` : address;
}

/** Jira's refusal as the tracker's error, or null for an answer to use. */
function refusal(operation: string, reply: Reply, now: number): IssueTrackerError | null {
  const { status, headers } = reply;
  if (status >= 300 && status < 400) {
    return status === 301 || status === 308
      ? fail(
          operation,
          "failed",
          `Jira moved to ${movedTo(reply.url, headers["location"])}. Connect with that address as the server URL.`,
        )
      : fail(operation, "unauthenticated", "Jira sent the request to a sign-in page.");
  }
  if (status >= 200 && status < 300) {
    // A proxy or SSO front end answers a rejected token with its own login page, or with a
    // 200 for an anonymous user.
    if (
      headers["x-ausername"] === "anonymous" ||
      (headers["content-type"] ?? "").includes("text/html")
    ) {
      return fail(operation, "unauthenticated", "Jira did not accept the access token.");
    }
    return null;
  }
  if (status === 401) return fail(operation, "unauthenticated", "Jira rejected the access token.");
  // Several reasons arrive as one comma-separated value: `OUT, AUTHENTICATION_DENIED`.
  const loginReasons = (headers["x-seraph-loginreason"] ?? "")
    .toLowerCase()
    .split(",")
    .map((reason) => reason.trim());
  if (status === 403 && loginReasons.some((reason) => SIGNED_OUT_REASONS.includes(reason))) {
    return fail(operation, "unauthenticated", "Jira refused to sign in with the access token.");
  }
  if (status === 429) {
    // An empty header is no delay given, not a delay of none.
    const wait = headers["retry-after"]?.trim();
    const seconds = wait === undefined || wait === "" ? Number.NaN : Number(wait);
    return fail(operation, "rate-limited", "Jira's rate limit was reached.", {
      retryAt: Number.isFinite(seconds) && seconds >= 0 ? now + seconds * 1_000 : undefined,
    });
  }
  const detail = jiraMessage(reply.text);
  if (status === 404) {
    return fail(
      operation,
      "not-found",
      detail ?? "Jira has no such issue, or this account cannot see it.",
    );
  }
  return fail(operation, "failed", detail ?? `Jira answered HTTP ${status}.`);
}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  const storedCredential = (operation: string) =>
    host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "Jira is not connected on this server."),
        ),
      ),
      Effect.filterOrFail(
        (credential): credential is IssueTrackerCredential & { readonly serverUrl: string } =>
          credential.serverUrl !== undefined,
        () => fail(operation, "unauthenticated", "This Jira account has no server saved."),
      ),
    );

  const send = Effect.fn("JiraApi.send")(function* (
    operation: string,
    input: {
      readonly method: "GET" | "POST" | "PUT";
      readonly path: string;
      readonly query?: Readonly<Record<string, string>>;
      readonly body?: unknown;
      readonly credential?: IssueTrackerCredential | undefined;
    },
  ) {
    yield* Effect.annotateCurrentSpan({
      "jira.operation": operation,
      "http.request.method": input.method,
    });
    const credential = input.credential ?? (yield* storedCredential(operation));
    if (credential.serverUrl === undefined) {
      return yield* fail(operation, "unauthenticated", "This Jira account has no server saved.");
    }
    const base = HttpClientRequest.make(input.method)(
      `${credential.serverUrl}/rest/api/2${input.path}`,
    ).pipe(
      HttpClientRequest.bearerToken(credential.token),
      HttpClientRequest.setUrlParams(input.query ?? {}),
      HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "t3code" }),
    );
    const reply: Reply = yield* Effect.gen(function* () {
      const response = yield* httpClient
        .execute(
          input.body === undefined ? base : base.pipe(HttpClientRequest.bodyJsonUnsafe(input.body)),
        )
        .pipe(
          // Client spans carry the query string, which holds JQL.
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
        );
      return {
        url: response.request.url,
        status: response.status,
        headers: response.headers,
        text: yield* response.text,
      };
    }).pipe(
      Effect.timeout(TIMEOUT),
      Effect.mapError((cause) =>
        fail(operation, "failed", "Jira could not be reached.", { cause }),
      ),
    );
    yield* Effect.annotateCurrentSpan({ "http.response.status_code": reply.status });
    const refused = refusal(operation, reply, yield* Clock.currentTimeMillis);
    if (refused !== null) return yield* refused;
    return reply.text;
  });

  const read = <S extends Schema.Decoder<unknown>>(
    operation: string,
    schema: S,
    input: Parameters<typeof send>[1],
  ): Effect.Effect<S["Type"], IssueTrackerError> =>
    send(operation, input).pipe(
      Effect.flatMap((text) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
          Effect.mapError((cause) =>
            fail(operation, "failed", "Jira returned a response this client could not read.", {
              cause,
            }),
          ),
        ),
      ),
    ) as Effect.Effect<S["Type"], IssueTrackerError>;

  const issuePath = (key: string) => `/issue/${encodeURIComponent(key)}`;

  const api: JiraApi["Service"] = {
    serverUrl: storedCredential("serverUrl").pipe(Effect.map((credential) => credential.serverUrl)),

    myself: (credential) => read("myself", User, { method: "GET", path: "/myself", credential }),

    projects: (credential) =>
      read("projects", Projects, { method: "GET", path: "/project", credential }),

    search: (input) =>
      read("search", SearchPage, {
        method: "POST",
        path: "/search",
        body: {
          jql: input.jql,
          startAt: input.startAt,
          maxResults: input.maxResults,
          // A `key = X` clause for an issue that does not exist is a 400 under strict validation.
          validateQuery: false,
          // `comment` is left out: it returns every comment body of every issue.
          fields: SUMMARY_FIELDS,
        },
      }),

    getIssue: (key) =>
      read("getIssue", Issue, {
        method: "GET",
        path: issuePath(key),
        query: {
          expand: "transitions,changelog",
          fields: [...SUMMARY_FIELDS, "description"].join(","),
        },
      }),

    getIssueHead: (key) =>
      read("getIssue", IssueHead, {
        method: "GET",
        path: issuePath(key),
        query: { fields: "summary,status,project" },
      }),

    getComments: (input) =>
      read("getComments", CommentPage, {
        method: "GET",
        path: `${issuePath(input.key)}/comment`,
        query: {
          orderBy: "-created",
          startAt: String(input.startAt),
          maxResults: String(input.maxResults),
        },
      }),

    transitions: (key) =>
      read("transitions", Transitions, {
        method: "GET",
        path: `${issuePath(key)}/transitions`,
        query: { expand: "transitions.fields" },
      }).pipe(Effect.map((body) => body.transitions)),

    issueTypes: (project) =>
      read("issueTypes", IssueTypes, {
        method: "GET",
        path: `/issue/createmeta/${encodeURIComponent(project)}/issuetypes`,
      }).pipe(Effect.map((body) => body.values ?? body.issueTypes ?? [])),

    createIssue: (fields) =>
      read("createIssue", Created, { method: "POST", path: "/issue", body: { fields } }).pipe(
        Effect.map((created) => created.key),
      ),

    updateIssue: (key, fields) =>
      send("updateIssue", { method: "PUT", path: issuePath(key), body: { fields } }).pipe(
        Effect.asVoid,
      ),

    assign: (key, name) =>
      send("assign", { method: "PUT", path: `${issuePath(key)}/assignee`, body: { name } }).pipe(
        Effect.asVoid,
      ),

    addComment: (key, body) =>
      send("addComment", {
        method: "POST",
        path: `${issuePath(key)}/comment`,
        body: { body },
      }).pipe(Effect.asVoid),

    transition: (input) =>
      send("transition", {
        method: "POST",
        path: `${issuePath(input.key)}/transitions`,
        body: {
          transition: { id: input.id },
          ...(input.fields === undefined ? {} : { fields: input.fields }),
        },
      }).pipe(Effect.asVoid),

    assignableUsers: (project) =>
      read("assignableUsers", Users, {
        method: "GET",
        path: "/user/assignable/search",
        query: { project, username: "", maxResults: "100" },
      }),

    labelSuggestions: read("labelSuggestions", LabelSuggestions, {
      method: "GET",
      path: "/jql/autocompletedata/suggestions",
      query: { fieldName: "labels", fieldValue: "" },
    }).pipe(Effect.map((body) => (body.results ?? []).map((result) => result.value))),
  };
  return JiraApi.of(api);
});

export const layer = Layer.effect(JiraApi, make);
