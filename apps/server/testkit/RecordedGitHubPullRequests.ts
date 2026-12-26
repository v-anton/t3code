import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubDriver from "@t3tools/source-control-github/server/driver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import recorded from "./fixtures/github_pull_request/responses.json" with { type: "json" };

export const RECORDED_VIEWER = "me";
export const RECORDED_REPOSITORY = "pingdotgg/t3code";

interface RecordedRemark {
  readonly id: string;
  readonly by: string;
  readonly at: string;
  readonly body?: string;
}

/** One pull request on the host. Every answer is a recorded GitHub response with these fields set. */
export interface RecordedPullRequest {
  readonly head?: string;
  readonly state?: "OPEN" | "MERGED" | "CLOSED";
  readonly mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  readonly updatedAt?: string;
  readonly checks?: Readonly<Record<string, "SUCCESS" | "FAILURE" | "RUNNING">>;
  readonly required?: ReadonlyArray<string>;
  readonly comments?: ReadonlyArray<RecordedRemark>;
  readonly reviews?: ReadonlyArray<RecordedRemark & { readonly verdict: string }>;
  readonly inline?: ReadonlyArray<RecordedRemark>;
  /** GitHub never asks for a rebase. GitLab does, so this is set on the provider's own answer. */
  readonly needsRebase?: boolean;
}

const decodeQuery = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      query: Schema.String,
      variables: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

const actor = (login: string) => ({
  __typename: login.endsWith("[bot]") ? "Bot" : "User",
  login: login.replace("[bot]", ""),
});

const conclusionsOf = (pr: RecordedPullRequest) => Object.values(pr.checks ?? { lint: "SUCCESS" });

const rollupOf = (pr: RecordedPullRequest) => {
  const states = conclusionsOf(pr);
  if (states.length === 0) return null;
  return states.includes("FAILURE")
    ? "FAILURE"
    : states.includes("RUNNING")
      ? "PENDING"
      : "SUCCESS";
};

const shared = (number: number, pr: RecordedPullRequest) => ({
  number,
  url: `https://github.com/${RECORDED_REPOSITORY}/pull/${number}`,
  state: pr.state ?? "OPEN",
  mergeable: pr.mergeable ?? "MERGEABLE",
  ...(pr.updatedAt !== undefined && { updatedAt: pr.updatedAt }),
});

const summary = (number: number, pr: RecordedPullRequest) => {
  const ended =
    pr.state === "MERGED" ? recorded.merged : pr.state === "CLOSED" ? recorded.closed : null;
  const rollup = rollupOf(pr);
  return {
    ...(ended ?? recorded.summary),
    ...shared(number, pr),
    ...(ended !== null &&
      pr.updatedAt !== undefined && {
        closedAt: pr.updatedAt,
        mergedAt: ended.mergedAt === null ? null : pr.updatedAt,
      }),
    commits: {
      nodes: [{ commit: { statusCheckRollup: rollup === null ? null : { state: rollup } } }],
    },
  };
};

const fingerprint = (number: number, pr: RecordedPullRequest) => {
  const states = conclusionsOf(pr);
  const count = (state: string) =>
    states.filter((each) => (each === "RUNNING" ? "IN_PROGRESS" : each) === state).length;
  const contexts = recorded.fingerprint.commits.nodes[0]!.commit.statusCheckRollup.contexts;
  return {
    ...recorded.fingerprint,
    ...shared(number, pr),
    headRefOid: pr.head ?? recorded.fingerprint.headRefOid,
    comments: { totalCount: pr.comments?.length ?? 0, nodes: [] },
    reviews: { totalCount: pr.reviews?.length ?? 0, nodes: [] },
    reviewThreads: { totalCount: pr.inline?.length ?? 0 },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup:
              states.length === 0
                ? null
                : {
                    contexts: {
                      ...contexts,
                      checkRunCountsByState: contexts.checkRunCountsByState.map(({ state }) => ({
                        state,
                        count: count(state),
                      })),
                    },
                  },
          },
        },
      ],
    },
  };
};

const checks = (pr: RecordedPullRequest) => {
  const commit = recorded.checks.commits.nodes[0]!.commit;
  const rollup = rollupOf(pr);
  return {
    ...recorded.checks,
    state: pr.state ?? "OPEN",
    headRefOid: pr.head ?? recorded.checks.headRefOid,
    commits: {
      nodes: [
        {
          commit: {
            ...commit,
            statusCheckRollup:
              rollup === null
                ? null
                : {
                    state: rollup,
                    contexts: {
                      ...commit.statusCheckRollup.contexts,
                      nodes: Object.entries(pr.checks ?? { lint: "SUCCESS" }).map(
                        ([name, state]) => ({
                          ...recorded.checkRun,
                          name,
                          isRequired: pr.required?.includes(name) ?? false,
                          ...(state === "RUNNING"
                            ? { status: "IN_PROGRESS", conclusion: null, completedAt: null }
                            : { conclusion: state }),
                        }),
                      ),
                    },
                  },
          },
        },
      ],
    },
  };
};

const conversation = (pr: RecordedPullRequest) => {
  const written = ({ id, by, at, body }: RecordedRemark) => ({
    id,
    author: actor(by),
    body: body ?? "Hello",
    lastEditedAt: null,
    createdAt: at,
  });
  const inline = recorded.thread.comments;
  return {
    ...recorded.conversation,
    comments: {
      ...recorded.conversation.comments,
      nodes: (pr.comments ?? []).map((remark) => ({ ...recorded.comment, ...written(remark) })),
    },
    reviews: {
      ...recorded.conversation.reviews,
      nodes: (pr.reviews ?? []).map(({ verdict, ...remark }) => ({
        ...recorded.review,
        id: remark.id,
        author: actor(remark.by),
        body: remark.body ?? "",
        state: verdict,
        submittedAt: remark.at,
      })),
    },
    reviewThreads: {
      ...recorded.conversation.reviewThreads,
      nodes: (pr.inline ?? []).map((remark) => ({
        ...recorded.thread,
        id: `thread-${remark.id}`,
        comments: { ...inline, nodes: [{ ...inline.nodes[0]!, ...written(remark) }] },
      })),
    },
  };
};

const answer = (operation: string, number: number, pr: RecordedPullRequest): object | null => {
  switch (operation) {
    case "PullRequestSummaryWithStacks":
      return summary(number, pr);
    case "PullRequestWatchFingerprint":
      return fingerprint(number, pr);
    case "PullRequestCheckContexts":
      return checks(pr);
    case "PullRequestConversation":
      return conversation(pr);
    case "PullRequestOverview":
      return {
        ...recorded.overview.pullRequest,
        ...shared(number, pr),
        headRefOid: pr.head ?? recorded.overview.pullRequest.headRefOid,
      };
    case "PullRequestMergeState":
      return {
        ...recorded.mergeState,
        headRefOid: pr.head ?? recorded.mergeState.headRefOid,
        mergeStateStatus: pr.mergeable === "CONFLICTING" ? "DIRTY" : "CLEAN",
      };
    default:
      return null;
  }
};

/** The real GitHub provider, reading `host` through recorded responses. */
export const makeRecordedGitHubProvider = Effect.fn("makeRecordedGitHubProvider")(function* (
  host: ReadonlyMap<number, RecordedPullRequest>,
  onRequest: (operation: string) => void = () => {},
) {
  const respond = Effect.fnUntraced(function* (body: string) {
    const { query, variables } = yield* decodeQuery(body);
    const operation = /query (\w+)/.exec(query)?.[1] ?? "unknown";
    onRequest(operation);
    const read = (number: unknown) => {
      const pr = typeof number === "number" ? host.get(number) : undefined;
      const found = pr === undefined ? null : answer(operation, number as number, pr);
      return found === null
        ? null
        : operation === "PullRequestOverview"
          ? { ...recorded.overview, pullRequest: found }
          : { pullRequest: found };
    };
    const data =
      variables["number"] === undefined
        ? Object.fromEntries(
            Object.keys(variables).flatMap((name) => {
              const alias = /^(_\d+)_number$/.exec(name)?.[1];
              return alias === undefined ? [] : [[`${alias}_repository`, read(variables[name])]];
            }),
          )
        : { repository: read(variables["number"]) };
    return Response.json({ data: { rateLimit: { cost: 1 }, ...data } });
  });
  const layerHttp = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const { pathname } = new URL(request.url);
      if (request.body._tag === "Uint8Array" && pathname === "/graphql") {
        return respond(new TextDecoder().decode(request.body.body)).pipe(
          Effect.orDie,
          Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
        );
      }
      onRequest(`${request.method} ${pathname}`);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          pathname === "/user"
            ? Response.json({ login: RECORDED_VIEWER, id: 1, name: null, avatar_url: "" })
            : Response.json({ message: "Not Found" }, { status: 404 }),
        ),
      );
    }),
  );
  const { pullRequests } = yield* GitHubDriver.driver.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          process: {
            run: ({ args }) =>
              Effect.succeed(
                TestSourceControlHost.processOutput(
                  args[0] === "auth" ? "token" : args.includes("user") ? RECORDED_VIEWER : "",
                ),
              ),
          },
        }),
        SourceControlRateLimit.layer,
        FeatureFlags.layerTest(),
        NodeServices.layer,
        NodeCrypto.layer,
        layerHttp,
      ),
    ),
  );
  const provider = pullRequests!;
  const needsRebase = (number: number) => host.get(number)?.needsRebase === true;
  // The provider waits a few milliseconds to batch its reads. On the real clock that wait ends by
  // itself, so a test can await a whole pass.
  return {
    ...provider,
    getChangeRequestSummary: (ref) => TestClock.withLive(provider.getChangeRequestSummary!(ref)),
    getChangeRequestActivity: (ref, detail) =>
      TestClock.withLive(provider.getChangeRequestActivity(ref, detail)),
    getChangeRequest: (ref) =>
      TestClock.withLive(provider.getChangeRequest(ref)).pipe(
        Effect.map((detail) =>
          needsRebase(ref.number) ? { ...detail, rebaseRequired: true } : detail,
        ),
      ),
    getChangeRequestWatchFingerprint: (ref) =>
      TestClock.withLive(provider.getChangeRequestWatchFingerprint!(ref)).pipe(
        Effect.map((found) =>
          found !== null && needsRebase(ref.number)
            ? { ...found, status: `${found.status} rebase` }
            : found,
        ),
      ),
  } satisfies typeof provider;
});
