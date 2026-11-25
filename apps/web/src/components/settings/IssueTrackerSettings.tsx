import { useAtomValue } from "@effect/atom-react";
import {
  boundIssueTrackerScopes,
  hasIssueTrackerTeams,
  issueTrackerBindInput,
  issueTrackerBindingFor,
  issueTrackerBindings,
  issueTrackerRows,
  issueTrackerScopeOptions,
  issueTrackerSummary,
} from "@t3tools/client-runtime/state/issue-trackers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ExternalLinkIcon, PlusIcon, XIcon } from "lucide-react";
import { useState, type ElementType } from "react";
import type {
  EnvironmentId,
  IssueTrackerConnection,
  IssueTrackerConnectionList,
  ProjectId,
} from "@t3tools/contracts";

import { useEnvironmentQuery } from "../../state/query";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { JiraIcon, LinearIcon } from "../Icons";
import { cn } from "~/lib/utils";

import { Badge } from "../ui/badge";
import { CheckboxMark } from "../ui/checkbox";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Collapsible, CollapsibleContent } from "../ui/collapsible";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type TrackerIcon = ElementType<{ className?: string }>;

/** Web art per tracker kind; the server supplies everything else about a tracker. */
const TRACKER_ICONS: Partial<Record<string, TrackerIcon>> = {
  linear: LinearIcon,
  jira: JiraIcon,
};

/**
 * Standalone issue trackers for one environment: connect each with a credential, and bind the
 * environment's projects to the tracker's scopes so their issues list beside the git
 * host's. Generic over the trackers the server reports; nothing here names Linear but its icon.
 */
export function IssueTrackerSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const title = gt("Issue trackers");
  const query = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
  );
  const canAddAccounts =
    useServerConfigs().get(environmentId)?.environment.capabilities.issueTrackerAccounts === true;
  const trackers = query.data?.trackers ?? [];
  const accounts = query.data?.accounts ?? [];
  if (query.data === null && query.isPending) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-8 w-full" />
        </div>
      </SettingsSection>
    );
  }
  if (query.data === null && query.error !== null) {
    return (
      <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
        <SettingsRow
          title={gt("Could not load issue trackers")}
          description={query.error}
          control={
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  if (trackers.length === 0) return null;
  return (
    <SettingsSection id={searchableSetting("issue-trackers").id} title={title}>
      {issueTrackerRows(query.data).map(({ connection, lead, key }) => (
        <TrackerRow
          // Drafts belong to one environment; switching must not carry them over.
          key={`${key}-${environmentId}`}
          environmentId={environmentId}
          tracker={connection}
          bindings={issueTrackerBindings(query.data)}
          refreshing={query.isPending}
          refreshFailed={query.error !== null}
          // Another account is added from the lead row, which stays while any is connected.
          canAddAccount={
            canAddAccounts &&
            lead &&
            (connection.connected || accounts.some((added) => added.tracker === connection.tracker))
          }
        />
      ))}
    </SettingsSection>
  );
}

function TrackerRow({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
  canAddAccount,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
  readonly canAddAccount: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const Icon = TRACKER_ICONS[tracker.tracker];
  const canEdit = useAtomValue(issueTrackerEnvironment.connect.permissionAtom(environmentId));
  const connect = useAtomCommand(issueTrackerEnvironment.connect, {
    label: `connect ${tracker.displayName}`,
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const [serverDraft, setServerDraft] = useState(tracker.serverUrl ?? "");
  const [tokenDraft, setTokenDraft] = useState("");
  // A tracker on the user's own server is saved with its address, so it takes an explicit Connect.
  const namesServer = tracker.server !== undefined && !tracker.connected;

  /** Null once the tracker accepted it; otherwise why not. An added account shows its own. */
  const submit = async (token: string | null, addAccount = false, serverUrl?: string) => {
    setBusy(true);
    if (!addAccount) setFailure(null);
    const server = serverUrl === undefined ? {} : { serverUrl };
    const result = await connect({
      environmentId,
      input: addAccount
        ? { tracker: tracker.tracker, token, addAccount, ...server }
        : { tracker: tracker.tracker, accountId: tracker.accountId, token, ...server },
    });
    setBusy(false);
    if (result._tag === "Success") {
      // The row outlives a connect or disconnect, so what was typed must not reappear.
      if (!addAccount) {
        setServerDraft("");
        setTokenDraft("");
      }
      return null;
    }
    const error = squashAtomCommandFailure(result);
    const message = error instanceof Error ? error.message : gt("The request failed.");
    if (!addAccount) setFailure(message);
    return message;
  };

  const inputId = `issue-tracker-${tracker.tracker}-${tracker.accountId ?? ""}-${environmentId}`;
  const usable = tracker.connected && tracker.account !== null;
  const summary = issueTrackerSummary(tracker, bindings, messages);

  return (
    <div className="first:rounded-t-xl last:rounded-b-xl transition-colors hover:bg-muted/20">
      <div className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
              {Icon ? <Icon className="size-4.5 text-foreground/80" /> : null}
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                  usable ? "bg-success" : "bg-muted-foreground/35",
                )}
              />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {tracker.displayName}
            </span>
            {tracker.workspace ? (
              <span className="truncate text-xs text-muted-foreground">{tracker.workspace}</span>
            ) : null}
            {tracker.connected && tracker.account === null ? (
              <Badge variant="destructive" size="sm">
                <T>Credential rejected</T>
              </Badge>
            ) : null}
          </div>
          <p className="text-xs leading-normal text-muted-foreground/80">{summary}</p>
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => setIsExpanded((open) => !open)}
          aria-expanded={isExpanded}
          aria-label={gt("Toggle {tracker} details", { tracker: tracker.displayName })}
        >
          <ChevronDownIcon
            className={cn("size-3.5 transition-transform", isExpanded && "rotate-180")}
          />
        </Button>
      </div>
      <Collapsible open={isExpanded} onOpenChange={setIsExpanded}>
        {/* Kept mounted so a pick awaiting its refresh stays locked when the panel is reopened. */}
        <CollapsibleContent keepMounted>
          {/* Locked while saving, so an edit made mid-request is not overwritten by the saved value. */}
          <fieldset disabled={!canEdit || busy} className="contents">
            <div className="px-3 pb-4 pt-1 sm:px-4">
              {tracker.server ? (
                <SettingsRow
                  title={<label htmlFor={`${inputId}-server`}>{tracker.server.label}</label>}
                  description={
                    tracker.connected
                      ? gt("The server this account is connected to. It cannot be changed.")
                      : undefined
                  }
                  control={
                    tracker.connected ? (
                      <span className="min-w-0 truncate text-xs text-muted-foreground">
                        {tracker.serverUrl ?? tracker.host}
                      </span>
                    ) : (
                      <Input
                        id={`${inputId}-server`}
                        size="sm"
                        className="w-full min-w-0 @min-[32rem]/settings-row:w-56"
                        inputMode="url"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={tracker.server.placeholder}
                        value={serverDraft}
                        onChange={(event) => setServerDraft(event.target.value)}
                      />
                    )
                  }
                />
              ) : null}
              <SettingsRow
                title={<label htmlFor={inputId}>{tracker.credential.label}</label>}
                description={
                  <>
                    <T>Stored on the server.</T>
                    {tracker.credential.helpUrl ? (
                      <>
                        {" "}
                        <InlineButton
                          render={
                            <a
                              href={tracker.credential.helpUrl}
                              target="_blank"
                              rel="noreferrer noopener"
                            />
                          }
                        >
                          <T>Create one</T>
                          <ExternalLinkIcon aria-hidden className="size-3" />
                        </InlineButton>
                      </>
                    ) : null}
                    {failure ? <span className="block text-destructive">{failure}</span> : null}
                  </>
                }
                control={
                  <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
                    {namesServer ? (
                      <>
                        <SecretInput
                          id={inputId}
                          size="sm"
                          className="min-w-0 flex-1"
                          value={tokenDraft}
                          onChange={(event) => setTokenDraft(event.target.value)}
                        />
                        <Button
                          type="button"
                          size="xs"
                          disabled={!serverDraft.trim() || !tokenDraft.trim()}
                          onClick={() => void submit(tokenDraft.trim(), false, serverDraft.trim())}
                        >
                          <T>Connect</T>
                        </Button>
                      </>
                    ) : (
                      <SecretInput
                        id={inputId}
                        size="sm"
                        className="min-w-0 flex-1"
                        configured={tracker.connected}
                        value=""
                        onCommit={(next) => {
                          if (next.trim()) void submit(next.trim());
                        }}
                      />
                    )}
                    {tracker.connected ? (
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost-destructive"
                        onClick={() => void submit(null)}
                        aria-label={gt("Disconnect {tracker}", { tracker: tracker.displayName })}
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                }
              />
              {usable ? (
                <ProjectBindings
                  environmentId={environmentId}
                  tracker={tracker}
                  bindings={bindings}
                  refreshing={refreshing}
                  refreshFailed={refreshFailed}
                />
              ) : null}
              {canAddAccount ? (
                <AddAccountRow
                  tracker={tracker}
                  onAdd={(token, serverUrl) => submit(token, true, serverUrl)}
                />
              ) : null}
            </div>
          </fieldset>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/** One picker per project of this environment: which of the tracker's scopes it reads, if any. */
function ProjectBindings({
  environmentId,
  tracker,
  bindings,
  refreshing,
  refreshFailed,
}: {
  readonly environmentId: EnvironmentId;
  readonly tracker: IssueTrackerConnection;
  readonly bindings: IssueTrackerConnectionList["bindings"];
  readonly refreshing: boolean;
  readonly refreshFailed: boolean;
}) {
  const gt = useGT();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const bind = useAtomCommand(issueTrackerEnvironment.bindProject, {
    label: `bind project to ${tracker.displayName}`,
  });
  const [picks, setPicks] = useState<Partial<Record<ProjectId, ReadonlyArray<string>>>>({});
  const [saving, setSaving] = useState(false);
  const held = Object.values(picks).some((scopes) => scopes !== undefined);
  if (held && !saving && !refreshing && !refreshFailed) setPicks({});
  const busy = saving || (held && refreshing);
  const bound = (projectId: ProjectId) =>
    picks[projectId] ?? boundIssueTrackerScopes(tracker, bindings[projectId]);
  if (projects.length === 0 || !hasIssueTrackerTeams(tracker, bindings)) return null;

  const change = async (projectId: ProjectId, scopes: ReadonlyArray<string>) => {
    if (busy) return;
    const binding = issueTrackerBindingFor(tracker, bound(projectId), scopes);
    const before = picks[projectId];
    setSaving(true);
    setPicks((current) => ({
      ...current,
      [projectId]: boundIssueTrackerScopes(tracker, binding ?? undefined),
    }));
    const result = await bind({
      environmentId,
      input: issueTrackerBindInput(projectId, tracker, binding),
    });
    if (result._tag !== "Success") setPicks((current) => ({ ...current, [projectId]: before }));
    setSaving(false);
  };

  return (
    <>
      <SettingsRow
        title={gt("Projects")}
        description={gt(
          "Pick one or more {tracker} {scope}s for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.",
          { tracker: tracker.displayName, scope: tracker.scopeNoun },
        )}
      />
      {projects.map((project) => {
        // A project bound to another tracker or account keeps that binding; this picker shows it unbound.
        const value = bound(project.id);
        const options = issueTrackerScopeOptions(tracker, value);
        return (
          <SettingsRow
            key={project.id}
            title={project.title}
            control={
              <Select
                multiple
                value={[...value]}
                disabled={busy}
                onValueChange={(next) => void change(project.id, next)}
              >
                <SelectTrigger
                  aria-label={gt("{tracker} {scope} for {project}", {
                    tracker: tracker.displayName,
                    scope: tracker.scopeNoun,
                    project: project.title,
                  })}
                  className="w-full @min-[32rem]/settings-row:w-56"
                  size="sm"
                >
                  <SelectValue>
                    {value.length === 0
                      ? gt("Not bound")
                      : value
                          .map(
                            (key) => tracker.scopes.find((scope) => scope.key === key)?.name ?? key,
                          )
                          .join(", ")}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {options.map((scope) => (
                    <SelectItem
                      key={scope.key}
                      value={scope.key}
                      disabled={!scope.addable}
                      // The checkbox marks each pick; Base UI's shading of selected rows reads as a cursor.
                      data-selected={undefined}
                    >
                      <span className="flex items-center gap-2">
                        <CheckboxMark checked={value.includes(scope.key)} />
                        {scope.name} ({scope.key})
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        );
      })}
    </>
  );
}

/** A credential, and the server where the tracker has one, for another account of the tracker. */
export function AddAccountRow({
  tracker,
  onAdd,
}: {
  readonly tracker: IssueTrackerConnection;
  /** Resolves to null once the account is saved, else to why it was refused. */
  readonly onAdd: (token: string, serverUrl?: string) => Promise<string | null>;
}) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  if (!adding) {
    return (
      <SettingsRow
        title={gt("Another account")}
        description={
          tracker.server
            ? gt("Connect a second {tracker} server or user.", { tracker: tracker.displayName })
            : gt("Connect a second {tracker} workspace or user.", { tracker: tracker.displayName })
        }
        control={
          <Button type="button" size="xs" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon className="size-3.5" />
            <T>Add account</T>
          </Button>
        }
      />
    );
  }
  // The form owns its drafts, so closing it leaves the next one empty.
  return (
    <AddAccountForm
      tracker={tracker}
      onAdd={(token, serverUrl) =>
        onAdd(token, serverUrl).then((failure) => {
          if (failure === null) setAdding(false);
          return failure;
        })
      }
    />
  );
}

function AddAccountForm({
  tracker,
  onAdd,
}: {
  readonly tracker: IssueTrackerConnection;
  readonly onAdd: (token: string, serverUrl?: string) => Promise<string | null>;
}) {
  const gt = useGT();
  const [serverDraft, setServerDraft] = useState("");
  const [tokenDraft, setTokenDraft] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const add = (token: string, serverUrl?: string) => {
    setFailure(null);
    void onAdd(token, serverUrl).then(setFailure);
  };
  const failureText = failure ? <span className="block text-destructive">{failure}</span> : null;
  const inputId = `issue-tracker-${tracker.tracker}-add-account`;
  if (tracker.server) {
    return (
      <>
        <SettingsRow
          title={<label htmlFor={`${inputId}-server`}>{tracker.server.label}</label>}
          description={gt("For the new {tracker} account.", { tracker: tracker.displayName })}
          control={
            <Input
              id={`${inputId}-server`}
              size="sm"
              className="w-full min-w-0 @min-[32rem]/settings-row:w-56"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder={tracker.server.placeholder}
              value={serverDraft}
              onChange={(event) => setServerDraft(event.target.value)}
            />
          }
        />
        <SettingsRow
          title={<label htmlFor={inputId}>{tracker.credential.label}</label>}
          description={failureText}
          control={
            <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
              <SecretInput
                id={inputId}
                size="sm"
                className="min-w-0 flex-1"
                value={tokenDraft}
                onChange={(event) => setTokenDraft(event.target.value)}
              />
              <Button
                type="button"
                size="xs"
                disabled={!serverDraft.trim() || !tokenDraft.trim()}
                onClick={() => add(tokenDraft.trim(), serverDraft.trim())}
              >
                <T>Connect</T>
              </Button>
            </div>
          }
        />
      </>
    );
  }
  return (
    <SettingsRow
      title={<label htmlFor={inputId}>{tracker.credential.label}</label>}
      description={
        <>
          {gt("For the new {tracker} account.", { tracker: tracker.displayName })}
          {failureText}
        </>
      }
      control={
        <SecretInput
          id={inputId}
          size="sm"
          className="w-full min-w-0 @min-[32rem]/settings-row:w-56"
          value=""
          onCommit={(next) => {
            if (next.trim()) add(next.trim());
          }}
        />
      }
    />
  );
}
