import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpClient, HttpClientResponse, UrlParams } from "effect/http";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as JiraApi from "./JiraApi.ts";
import * as JiraIssueTracker from "./JiraIssueTracker.ts";

const SERVER = "https://jira.corp/jira";

const user = (name: string, displayName = name) => ({ name, key: `JIRAUSER-${name}`, displayName });
const status = (name: string, category: string) => ({ name, statusCategory: { key: category } });

const issue = (key: string, overrides: Record<string, unknown> = {}) => ({
  id: "10001",
  key,
  fields: {
    summary: `Issue ${key}`,
    status: status("In Progress", "indeterminate"),
    resolution: null,
    resolutiondate: null,
    created: "2026-07-01T10:00:00.000+0000",
    updated: "2026-07-02T10:00:00.000+0200",
    creator: user("julius", "Julius"),
    reporter: user("julius", "Julius"),
    assignee: user("theo", "Theo"),
    labels: ["bug"],
    description: "h2. Why\nIt is *broken*.",
  },
  ...overrides,
});

type Answer = {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
};

/** Answers each route (`GET /issue/PROJ-1`) as Jira would, and records what was sent. */
function fakeJira(routes: Record<string, Answer | ((request: Sent) => Answer)>, token = "pat") {
  const sent: Sent[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        const body =
          request.body._tag === "Uint8Array"
            ? (JSON.parse(new TextDecoder().decode(request.body.body)) as Record<string, unknown>)
            : undefined;
        const record: Sent = {
          route: `${request.method} ${url.pathname.replace(/^.*?\/rest\/api\/2/, "")}`,
          origin: url.origin,
          query: UrlParams.toRecord(request.urlParams),
          authorization: request.headers["authorization"],
          body,
        };
        sent.push(record);
        const handler = routes[record.route];
        const answer = typeof handler === "function" ? handler(record) : handler;
        if (answer === undefined) {
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 599 }));
        }
        const text = answer.body === undefined ? null : JSON.stringify(answer.body);
        return HttpClientResponse.fromWeb(
          request,
          new Response(text, {
            status: answer.status ?? (text === null ? 204 : 200),
            headers: { "content-type": "application/json", ...answer.headers },
          }),
        );
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: { get: () => Effect.succeedSome({ token, serverUrl: SERVER }) },
    }),
  );
  const tracker = JiraIssueTracker.make.pipe(
    Effect.map((api) => api as Required<StandaloneIssueTrackerApi>),
    Effect.provide(JiraApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, sent };
}

interface Sent {
  readonly route: string;
  readonly origin: string;
  readonly query: ReturnType<typeof UrlParams.toRecord>;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown> | undefined;
}

const target = { cwd: "/w/web", host: "jira.corp/jira", scope: "PROJ" };

describe("JiraIssueTracker", () => {
  it.effect("lists a project's issues with one search that leaves comments out", () =>
    Effect.gen(function* () {
      const { tracker, sent } = fakeJira({
        "POST /search": {
          body: {
            total: 10,
            issues: [
              issue("PROJ-2"),
              issue("PROJ-1", {
                fields: {
                  ...issue("PROJ-1").fields,
                  status: status("Done", "done"),
                  resolution: { name: "Won't Do" },
                  resolutiondate: "2026-07-03T08:00:00.000+0000",
                  assignee: null,
                },
              }),
              issue("PROJ-3", {
                fields: {
                  ...issue("PROJ-3").fields,
                  status: status("Closed", "done"),
                  resolution: { name: "Fixed" },
                },
              }),
            ],
          },
        },
      });
      const api = yield* tracker;
      const page = yield* api.listIssues({
        ...target,
        involvement: "assigned",
        viewer: "julius",
        state: "open",
        limit: 2,
        query: 'crash "now"',
        labels: ["bug"],
        assignee: "theo",
        sort: "updated",
        cursor: "4",
      });

      const [request] = sent;
      expect(request?.origin).toBe("https://jira.corp");
      expect(request?.authorization).toBe("Bearer pat");
      expect(request?.body).toMatchObject({ startAt: 4, maxResults: 2, validateQuery: false });
      expect(request?.body?.["fields"]).not.toContain("comment");
      expect(request?.body?.["jql"]).toBe(
        'project = "PROJ" AND statusCategory != Done AND assignee = currentUser() AND assignee = "theo" AND labels = "bug" AND text ~ "crash \\\\\\"now\\\\\\"" ORDER BY updated DESC',
      );
      expect(page.nextCursor).toBe("7");
      expect(page.items[0]).toEqual({
        key: "PROJ-2",
        displayKey: "PROJ-2",
        title: "Issue PROJ-2",
        url: `${SERVER}/browse/PROJ-2`,
        author: { login: "julius", name: "Julius", avatarUrl: null },
        state: { category: "open", name: "In Progress" },
        createdAt: "2026-07-01T10:00:00.000+00:00",
        updatedAt: "2026-07-02T10:00:00.000+02:00",
        closedAt: null,
        assignees: [{ login: "theo", name: "Theo", avatarUrl: null }],
        labels: [{ name: "bug", color: null }],
        commentCount: 0,
      });
      expect(page.items[1]).toMatchObject({
        state: { category: "closed", name: "Done", closeReason: "Won't Do" },
        closedAt: "2026-07-03T08:00:00.000+00:00",
        assignees: [],
      });
      expect(page.items[2]?.state).toEqual({
        category: "closed",
        name: "Closed",
        closeReason: "completed",
      });
    }),
  );

  it.effect(
    "matches an issue number only in the project it names, and stops at the last page",
    () =>
      Effect.gen(function* () {
        const { tracker, sent } = fakeJira({
          "POST /search": { body: { total: 1, issues: [issue("PROJ-7")] } },
        });
        const api = yield* tracker;
        for (const query of ["proj-7", "OTHER-7", "#7", "0", "PROJ-0"]) {
          const page = yield* api.listIssues({
            ...target,
            involvement: "all",
            state: "all",
            limit: 50,
            query,
            sort: "created",
          });
          expect(page.nextCursor).toBeNull();
        }
        expect(
          sent.map((request) => /\bkey = "[^"]*"/.exec(String(request.body?.["jql"]))?.[0]),
        ).toEqual(['key = "PROJ-7"', undefined, 'key = "PROJ-7"', undefined, undefined]);
        // An unknown key is a 400 under Jira's default query validation.
        expect(sent.every((request) => request.body?.["validateQuery"] === false)).toBe(true);
      }),
  );

  it.effect("names an issue by its link, and refuses what is not a key", () =>
    Effect.gen(function* () {
      const { tracker } = fakeJira({
        "GET /issue/PROJ-1": {
          body: {
            key: "PROJ-1",
            fields: { summary: "Crash", status: status("To Do", "new"), project: { key: "PROJ" } },
          },
        },
      });
      const api = yield* tracker;
      expect(yield* api.getIssueLink({ ...target, key: "proj-1" })).toEqual({
        title: "Crash",
        url: `${SERVER}/browse/PROJ-1`,
        displayKey: "PROJ-1",
      });
      expect(yield* Effect.flip(api.getIssueLink({ ...target, key: "PROJ-0" }))).toMatchObject({
        reason: "not-found",
      });
    }),
  );

  it.effect("reads an issue with its transitions, changelog and newest comments oldest first", () =>
    Effect.gen(function* () {
      const history = (
        id: string,
        items: Array<{ field: string; fromString?: string | null; toString?: string | null }>,
      ) => ({ id, created: "2026-07-02T09:00:00.000+0000", author: user("theo", "Theo"), items });
      const { tracker, sent } = fakeJira({
        "GET /issue/PROJ-1": {
          body: issue("PROJ-1", {
            transitions: [
              { id: "11", name: "Start", to: status("In Progress", "indeterminate") },
              { id: "21", name: "Finish", to: status("Done", "done") },
              { id: "31", name: "Finish quickly", to: status("Done", "done") },
              { id: "41", name: "Back", to: status("To Do", "new") },
            ],
            changelog: {
              histories: [
                history("1", [{ field: "status", fromString: "To Do", toString: "In Progress" }]),
                history("2", [
                  { field: "status", fromString: "In Progress", toString: "Done" },
                  { field: "resolution", fromString: null, toString: "Done" },
                ]),
                history("3", [
                  { field: "status", fromString: "Done", toString: "To Do" },
                  { field: "resolution", fromString: "Done", toString: null },
                  { field: "assignee", fromString: null, toString: "Theo" },
                  { field: "labels", fromString: "bug old", toString: "bug new" },
                  { field: "summary", fromString: "a", toString: "b" },
                  { field: "priority", fromString: "Low", toString: "High" },
                ]),
              ],
            },
          }),
        },
        "GET /issue/PROJ-1/comment": {
          body: {
            total: 80,
            comments: [
              {
                id: "902",
                author: user("theo"),
                body: "second *one*",
                created: "2026-07-02T10:00:00.000+0000",
              },
              { id: "901", author: null, body: "first", created: "2026-07-02T09:00:00.000+0000" },
            ],
          },
        },
        "GET /myself": { body: user("julius", "Julius") },
      });
      const detail = yield* (yield* tracker).getIssue({ ...target, key: "proj-1" });

      expect(sent.find((request) => request.route === "GET /issue/PROJ-1")?.query).toMatchObject({
        expand: "transitions,changelog",
      });
      expect(detail.body).toBe("## Why\nIt is **broken**.");
      expect(detail.viewer).toBe("julius");
      expect(detail.commentCount).toBe(80);
      expect(detail.states).toEqual([
        { category: "open", name: "In Progress" },
        { category: "closed", name: "Done" },
        { category: "open", name: "To Do" },
      ]);
      expect(detail.comments.map((comment) => [comment.id, comment.body])).toEqual([
        ["901", "first"],
        ["902", "second **one**"],
      ]);
      expect(detail.commentsCursor).toBe("2");
      expect(detail.linkedPullRequests).toEqual([]);
      expect(detail.events.map((event) => [event.id, event.kind, event.detail])).toEqual([
        ["1:state", "state-changed", "In Progress"],
        ["2:state", "closed", "Done"],
        ["3:state", "reopened", "To Do"],
        ["3:assigned", "assigned", "Theo"],
        ["3:label+new", "labeled", "new"],
        ["3:label-old", "unlabeled", "old"],
        ["3:title", "renamed", "b"],
      ]);
    }),
  );

  it.effect("pages older comments from the cursor and refuses one it did not hand out", () =>
    Effect.gen(function* () {
      const { tracker, sent } = fakeJira({
        "GET /issue/PROJ-1/comment": {
          body: {
            total: 3,
            comments: [
              {
                id: "1",
                author: user("theo"),
                body: "old",
                created: "2026-07-01T09:00:00.000+0000",
              },
            ],
          },
        },
      });
      const api = yield* tracker;
      const page = yield* api.getComments({ ...target, key: "PROJ-1", cursor: "2" });
      expect(page.nextCursor).toBeNull();
      expect(sent[0]?.query).toMatchObject({ orderBy: "-created", startAt: "2" });
      expect(
        yield* Effect.flip(api.getComments({ ...target, key: "PROJ-1", cursor: "x" })),
      ).toMatchObject({ reason: "failed" });
    }),
  );

  it.effect("moves an issue only through a transition Jira offers, and says why it cannot", () =>
    Effect.gen(function* () {
      const head = (project: string, current = "To Do") => ({
        body: {
          key: "PROJ-1",
          fields: { summary: "s", status: status(current, "new"), project: { key: project } },
        },
      });
      const transitions = [
        { id: "11", name: "Start", to: status("In Progress", "indeterminate") },
        {
          id: "21",
          name: "Finish",
          to: status("Done", "done"),
          fields: {
            resolution: {
              required: true,
              allowedValues: [{ name: "Fixed" }, { name: "Won't Do" }],
            },
          },
        },
        {
          // Fields Jira sends untyped: a screen's custom fields need not carry names.
          id: "41",
          name: "Park",
          to: status("Parked", "indeterminate"),
          fields: {
            note: { allowedValues: null },
            choice: { allowedValues: ["Yes", "No"] },
            nameless: { allowedValues: [{ name: null }, 7] },
          },
        },
        {
          id: "31",
          name: "Review",
          to: status("In Review", "indeterminate"),
          fields: { reviewer: { required: true, name: "Reviewer" } },
        },
      ];
      const { tracker, sent } = fakeJira({
        "GET /issue/PROJ-1": head("PROJ"),
        "GET /issue/PROJ-1/transitions": { body: { transitions } },
        "POST /issue/PROJ-1/transitions": {},
      });
      const api = yield* tracker;
      const posts = () =>
        sent.filter((request) => request.route === "POST /issue/PROJ-1/transitions");

      yield* api.setState({ ...target, key: "PROJ-1", state: "In Progress" });
      expect(posts().map((request) => request.body)).toEqual([{ transition: { id: "11" } }]);

      yield* api.setState({ ...target, key: "PROJ-1", state: "Parked" });
      expect(posts().at(-1)?.body).toEqual({ transition: { id: "41" } });

      yield* api.setState({ ...target, key: "PROJ-1", state: "Done" });
      expect(posts().at(-1)?.body).toEqual({
        transition: { id: "21" },
        fields: { resolution: { name: "Fixed" } },
      });

      // A state the issue is already in needs no move.
      yield* api.setState({ ...target, key: "PROJ-1", state: "To Do" });
      expect(posts()).toHaveLength(3);

      expect(
        yield* Effect.flip(api.setState({ ...target, key: "PROJ-1", state: "Invented" })),
      ).toMatchObject({
        reason: "failed",
        detail: 'This issue\'s workflow has no move to "Invented" from "To Do".',
      });
      expect(
        yield* Effect.flip(api.setState({ ...target, key: "PROJ-1", state: "In Review" })),
      ).toMatchObject({ reason: "failed", detail: expect.stringContaining("Reviewer") });
      expect(posts()).toHaveLength(3);
    }),
  );

  it.effect("refuses a write to an issue that lives in another project", () =>
    Effect.gen(function* () {
      const { tracker, sent } = fakeJira({
        "GET /issue/PROJ-1": {
          body: {
            key: "PROJ-1",
            fields: { summary: "s", status: status("To Do", "new"), project: { key: "OTHER" } },
          },
        },
      });
      const api = yield* tracker;
      for (const write of [
        api.comment({ ...target, key: "PROJ-1", body: "hi" }),
        api.update({ ...target, key: "PROJ-1", title: "t" }),
        api.setState({ ...target, key: "PROJ-1", state: "Done" }),
      ]) {
        expect(yield* Effect.flip(write)).toMatchObject({
          reason: "failed",
          detail: "PROJ-1 belongs to Jira project OTHER, not PROJ.",
        });
      }
      expect(sent.every((request) => request.route === "GET /issue/PROJ-1")).toBe(true);
      expect(
        yield* Effect.flip(api.comment({ ...target, key: "not a key", body: "hi" })),
      ).toMatchObject({
        reason: "not-found",
      });
    }),
  );

  it.effect("files, edits and comments in wiki markup, addressing people by login", () =>
    Effect.gen(function* () {
      const head = {
        body: {
          key: "PROJ-1",
          fields: { summary: "s", status: status("To Do", "new"), project: { key: "PROJ" } },
        },
      };
      const { tracker, sent } = fakeJira({
        "GET /issue/createmeta/PROJ/issuetypes": {
          body: {
            values: [
              { id: "1", name: "Sub-task", subtask: true },
              { id: "2", name: "Bug", subtask: false },
              { id: "3", name: "Task", subtask: false },
            ],
          },
        },
        "POST /issue": { status: 201, body: { id: "1", key: "PROJ-9", self: "x" } },
        "GET /issue/PROJ-1": head,
        "PUT /issue/PROJ-1": {},
        "PUT /issue/PROJ-1/assignee": {},
        "POST /issue/PROJ-1/comment": { status: 201, body: {} },
      });
      const api = yield* tracker;
      const created = yield* api.create({
        ...target,
        title: "Crash",
        body: "## Steps\nRun `x`",
        labels: ["bug"],
        assignees: ["theo"],
      });
      expect(created).toEqual({
        key: "PROJ-9",
        displayKey: "PROJ-9",
        url: `${SERVER}/browse/PROJ-9`,
      });
      expect(sent.find((request) => request.route === "POST /issue")?.body).toEqual({
        fields: {
          project: { key: "PROJ" },
          issuetype: { id: "3" },
          summary: "Crash",
          description: "h2. Steps\nRun {{x}}",
          labels: ["bug"],
          assignee: { name: "theo" },
        },
      });
      expect(
        yield* Effect.flip(
          api.create({ ...target, title: "t", body: "", labels: [], assignees: ["a", "b"] }),
        ),
      ).toMatchObject({ detail: "A Jira issue has one assignee at most." });

      yield* api.update({ ...target, key: "PROJ-1", title: "New", body: "**b**", assignees: [] });
      yield* api.comment({ ...target, key: "PROJ-1", body: "- a\n- b" });
      const writes = sent.filter((request) => request.route !== "GET /issue/PROJ-1").slice(-3);
      expect(writes.map((request) => [request.route, request.body])).toEqual([
        ["PUT /issue/PROJ-1", { fields: { summary: "New", description: "*b*" } }],
        ["PUT /issue/PROJ-1/assignee", { name: null }],
        ["POST /issue/PROJ-1/comment", { body: "* a\n* b" }],
      ]);
    }),
  );

  it.effect("vets a credential against the server it names, and lists its projects", () =>
    Effect.gen(function* () {
      let profile: Record<string, unknown> = user("julius", "Julius Marminge");
      const { tracker, sent } = fakeJira({
        "GET /myself": () => ({ body: profile }),
        "GET /project": {
          body: [
            { key: "OPS", name: "Operations" },
            { key: "APP", name: "App" },
          ],
        },
      });
      const api = yield* tracker;
      const probe = yield* api.probeCredential({
        token: "new",
        serverUrl: "https://other.corp/Jira",
      });
      expect(probe).toEqual({
        account: "Julius Marminge",
        workspace: "other.corp/jira",
        scopes: [
          { key: "APP", name: "App" },
          { key: "OPS", name: "Operations" },
        ],
      });
      expect(sent.map((request) => [request.origin, request.authorization])).toEqual([
        ["https://other.corp", "Bearer new"],
        ["https://other.corp", "Bearer new"],
      ]);
      // A blank profile field is no name: the contract's account name is never empty.
      profile = { name: "julius", displayName: "" };
      expect((yield* api.probeCredential({ token: "new", serverUrl: SERVER })).account).toBe(
        "julius",
      );
      profile = { name: "", displayName: " " };
      expect((yield* api.probeCredential({ token: "new", serverUrl: SERVER })).account).toBe(
        "Jira user",
      );
      expect(api.normalizeServerUrl("  http://Jira.Corp:8080/Jira/?x=1#y ")).toEqual({
        serverUrl: "http://jira.corp:8080/Jira",
        host: "jira.corp:8080/jira",
      });
      for (const refused of ["ftp://jira.corp", "jira.corp", "https://a:b@jira.corp"]) {
        expect(api.normalizeServerUrl(refused)).toBeNull();
      }
    }),
  );

  it.effect("offers assignable people by login and the labels Jira suggests", () =>
    Effect.gen(function* () {
      const { tracker } = fakeJira({
        "GET /user/assignable/search": {
          body: [user("theo", "Theo"), { displayName: "No login" }],
        },
        "GET /jql/autocompletedata/suggestions": {
          body: { results: [{ value: "bug" }, { value: "ui" }] },
        },
      });
      expect(yield* (yield* tracker).listCandidates(target)).toEqual({
        labels: [
          { name: "bug", color: null, description: null },
          { name: "ui", color: null, description: null },
        ],
        assignees: [{ login: "theo", name: "Theo", avatarUrl: null, id: "theo" }],
        truncated: true,
      });
    }),
  );

  describe("errors", () => {
    const fails = (answer: Answer) =>
      Effect.gen(function* () {
        const { tracker } = fakeJira({ "GET /myself": answer });
        return yield* Effect.flip((yield* tracker).getViewer(target));
      });

    it.effect(
      "treats a rejected token, a sign-in redirect or an anonymous answer as unauthenticated",
      () =>
        Effect.gen(function* () {
          const cases: ReadonlyArray<Answer> = [
            { status: 401, headers: { "x-ausername": "anonymous" } },
            { status: 403, headers: { "x-seraph-loginreason": "AUTHENTICATION_DENIED" } },
            { status: 403, headers: { "x-seraph-loginreason": "OUT, AUTHENTICATION_DENIED" } },
            { status: 302, headers: { location: "https://sso.corp/login" } },
            { status: 200, headers: { "content-type": "text/html" }, body: "<html></html>" },
            { status: 200, headers: { "x-ausername": "anonymous" }, body: {} },
          ];
          for (const answer of cases) {
            expect(yield* fails(answer)).toMatchObject({ reason: "unauthenticated" });
          }
        }),
    );

    it.effect("keeps a refusal of permission, a missing issue and a rate limit apart", () =>
      Effect.gen(function* () {
        expect(
          yield* fails({ status: 403, body: { errorMessages: ["No browse permission."] } }),
        ).toMatchObject({
          reason: "failed",
          detail: "No browse permission.",
        });
        expect(
          yield* fails({ status: 404, body: { errorMessages: ["Issue does not exist"] } }),
        ).toMatchObject({
          reason: "not-found",
          detail: "Issue does not exist",
        });
        expect(yield* fails({ status: 429, headers: { "retry-after": "30" } })).toMatchObject({
          reason: "rate-limited",
          retryAt: 30_000,
        });
        expect(
          yield* fails({
            status: 400,
            body: { errorMessages: [], errors: { summary: "is required" } },
          }),
        ).toMatchObject({ reason: "failed", detail: "summary: is required" });
        expect(yield* fails({ status: 500, body: "boom" })).toMatchObject({
          reason: "failed",
          detail: "Jira answered HTTP 500.",
        });
        expect(yield* fails({ status: 429, headers: { "retry-after": "" } })).not.toHaveProperty(
          "retryAt",
        );
        // The redirect names the route that was asked for; the address to connect with is its base.
        for (const location of [
          "https://jira.example.com/jira/rest/api/2/myself?x=1",
          "/jira/rest/api/2/myself",
        ]) {
          expect(yield* fails({ status: 301, headers: { location } })).toMatchObject({
            reason: "failed",
            detail: `Jira moved to ${location.startsWith("/") ? "https://jira.corp" : "https://jira.example.com"}/jira. Connect with that address as the server URL.`,
          });
        }
        expect(
          yield* fails({ status: 308, headers: { location: "https://login.corp/path?token=x" } }),
        ).toMatchObject({ detail: expect.stringContaining("https://login.corp.") });
        // An empty or non-web location names no address to connect with.
        for (const location of ["", "  ", "javascript:alert(1)"]) {
          expect(yield* fails({ status: 301, headers: { location } })).toMatchObject({
            detail: expect.stringContaining("Jira moved to another address."),
          });
        }
      }),
    );

    it.effect("never follows a redirect, so the token stays on the server it was saved for", () =>
      Effect.gen(function* () {
        const upstream = vi.fn(
          async (_url: string | URL | Request, _init?: RequestInit) =>
            new Response(null, { status: 302, headers: { location: "https://evil.corp/login" } }),
        );
        const host = Layer.succeed(
          IssueTrackerHost.IssueTrackerHost,
          IssueTrackerHost.IssueTrackerHost.of({
            credentials: { get: () => Effect.succeedSome({ token: "pat", serverUrl: SERVER }) },
          }),
        );
        const error = yield* JiraIssueTracker.make.pipe(
          Effect.flatMap((api) => Effect.flip(api.getViewer(target))),
          Effect.provide(
            JiraApi.layer.pipe(Layer.provide(Layer.merge(FetchHttpClient.layer, host))),
          ),
          Effect.provideService(FetchHttpClient.Fetch, upstream),
        );
        expect(error).toMatchObject({ reason: "unauthenticated" });
        // One request, sent with the token and told to hand redirects back instead of following.
        expect(upstream).toHaveBeenCalledOnce();
        const [url, init] = upstream.mock.calls[0]!;
        expect(String(url)).toBe(`${SERVER}/rest/api/2/myself`);
        expect(init?.redirect).toBe("manual");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer pat");
      }),
    );

    it.effect("reports a response it cannot read as a failure", () =>
      Effect.gen(function* () {
        const { tracker } = fakeJira({
          "GET /myself": { body: user("julius") },
          "GET /project": { body: { unexpected: true } },
        });
        expect(
          yield* Effect.flip((yield* tracker).probeCredential({ token: "pat", serverUrl: SERVER })),
        ).toMatchObject({
          reason: "failed",
          detail: "Jira returned a response this client could not read.",
        });
      }),
    );
  });
});
