import { MEMORY_KIND_LABELS, MEMORY_SCOPE_LABELS } from "@t3tools/client-runtime/memory-copy";
import { filterMemories } from "@t3tools/client-runtime/state/memory";
import type { EnvironmentId, MemoryId } from "@t3tools/contracts/baseSchemas";
import type { MemoryRecord } from "@t3tools/contracts/memory";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  Trash2Icon,
} from "lucide-react";
import { useId, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { memoryEnvironment } from "../../state/memory";
import { useEnvironmentQuery } from "../../state/query";
import { textDirection } from "../../textDirection";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { MemoryListFilter } from "./MemoryFilters";
import { SettingsRow } from "./settingsLayout";
import { SourceThreadLink } from "./SourceThreadLink";

/** What a row can do to its memory. Each settles once the server has answered. */
export interface MemoryActions {
  readonly edit: (memory: MemoryRecord) => void;
  readonly togglePin: (memory: MemoryRecord) => Promise<void>;
  readonly markReviewed: (memory: MemoryRecord) => Promise<void>;
  readonly forget: (memory: MemoryRecord) => Promise<void>;
}

interface MemoryRowContext {
  readonly environmentId: EnvironmentId;
  readonly actions: MemoryActions;
  readonly canOperate: boolean;
  /** The list covers several projects, so a row names its own. */
  readonly showProject: boolean;
}

/** A memory the search found beyond the end of the loaded list. */
export function UnlistedMemoryRow({
  id,
  filter,
  ...context
}: MemoryRowContext & { readonly id: MemoryId; readonly filter: MemoryListFilter }) {
  const { data } = useEnvironmentQuery(
    memoryEnvironment.getMemory({ environmentId: context.environmentId, input: { id } }),
  );
  const memory = data?.memory ?? null;
  if (memory === null || filterMemories([memory], filter).length === 0) return null;
  return <MemoryRow memory={memory} {...context} />;
}

export function MemoryRow({
  environmentId,
  memory,
  actions,
  canOperate,
  showProject,
}: MemoryRowContext & { readonly memory: MemoryRecord }) {
  const gt = useGT();
  const m = useMessages();
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { title, scope } = memory;
  const isNew = memory.reviewedAt === null;
  const hasDetails =
    memory.body !== memory.summary || memory.symbols.length > 0 || memory.cues.length > 0;
  const disabled = !canOperate || busy;

  const run = async (action: (memory: MemoryRecord) => Promise<void>) => {
    setBusy(true);
    await action(memory);
    setBusy(false);
  };
  const forget = async () => {
    const message = `${gt`Forget "${{ title }}"?`}\n${gt`Agents will no longer know it. This cannot be undone.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) await run(actions.forget);
  };
  const pinLabel = memory.pinned ? gt`Unpin` : gt`Pin so agents get it in every thread`;

  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-1.5">
          <span dir={textDirection(title)}>{title}</span>
          {memory.pinned ? (
            <Badge size="sm" variant="secondary">
              <T context="badge on a pinned memory">Pinned</T>
            </Badge>
          ) : null}
          {isNew ? (
            <Badge size="sm" variant="info">
              <T context="badge, nobody has reviewed this memory yet">New</T>
            </Badge>
          ) : null}
        </span>
      }
      description={<span dir={textDirection(memory.summary)}>{memory.summary}</span>}
      status={
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge variant="outline">{m(MEMORY_KIND_LABELS[memory.kind])}</Badge>
          {scope.type === "global" ? (
            <span>{m(MEMORY_SCOPE_LABELS.global)}</span>
          ) : (
            <>
              {showProject ? <MemoryPath path={scope.scopeKey} /> : null}
              {scope.type === "path" ? <MemoryPath path={scope.pathPrefix} /> : null}
            </>
          )}
          <span>
            <RelativeTime timestamp={memory.updatedAt} />
          </span>
          {memory.provenance.threadId === null ? null : (
            <span className="inline-flex min-w-0 items-center gap-1">
              <T>
                From{" "}
                <Var>
                  <SourceThreadLink
                    environmentId={environmentId}
                    reference={{ threadId: memory.provenance.threadId }}
                  />
                </Var>
              </T>
            </span>
          )}
          {hasDetails ? (
            <Button
              size="micro"
              variant="ghost-muted"
              aria-expanded={open}
              aria-controls={open ? detailsId : undefined}
              onClick={() => setOpen(!open)}
            >
              {open ? <T>Hide details</T> : <T>Show details</T>}
            </Button>
          ) : null}
        </div>
      }
      control={
        <div className="flex items-center gap-1">
          {isNew ? (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled}
              aria-label={gt`Mark "${{ title }}" reviewed`}
              onClick={() => void run(actions.markReviewed)}
            >
              <CheckIcon aria-hidden />
              <T>Mark reviewed</T>
            </Button>
          ) : null}
          <SharedTooltipTrigger
            label={pinLabel}
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={disabled}
                aria-label={memory.pinned ? gt`Unpin "${{ title }}"` : gt`Pin "${{ title }}"`}
                onClick={() => void run(actions.togglePin)}
              />
            }
          >
            {memory.pinned ? <PinOffIcon aria-hidden /> : <PinIcon aria-hidden />}
          </SharedTooltipTrigger>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={disabled}
                  aria-label={gt`Actions for ${{ title }}`}
                />
              }
            >
              <MoreHorizontalIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => actions.edit(memory)}>
                <PencilIcon />
                <T>Edit</T>
              </MenuItem>
              <MenuSeparator />
              <MenuItem variant="destructive" onClick={() => void forget()}>
                <Trash2Icon />
                <T context="verb, make agents forget a memory">Forget</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      }
    >
      {open && hasDetails ? (
        <div id={detailsId} className="space-y-2 pt-2 pb-2 text-xs">
          <p
            dir={textDirection(memory.body)}
            className="max-w-2xl whitespace-pre-wrap wrap-anywhere text-foreground"
          >
            {memory.body}
          </p>
          {memory.symbols.length > 0 ? (
            <p className="flex flex-wrap gap-1.5">
              {memory.symbols.map((symbol) => (
                <code key={symbol} dir="ltr" className="wrap-anywhere text-muted-foreground">
                  {symbol}
                </code>
              ))}
            </p>
          ) : null}
          {memory.cues.length > 0 ? (
            <p className="text-muted-foreground">
              <T>
                Search words: <Var>{memory.cues.join(", ")}</Var>
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}

function MemoryPath({ path }: { readonly path: string }) {
  return (
    <SharedTooltipTrigger label={path} render={<span dir="ltr" className="max-w-64 truncate" />}>
      {path}
    </SharedTooltipTrigger>
  );
}
