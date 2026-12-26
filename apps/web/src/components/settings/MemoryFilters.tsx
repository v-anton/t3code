import { MEMORY_KIND_LABELS, MEMORY_SCOPE_LABELS } from "@t3tools/client-runtime/memory-copy";
import type { MemoryFilter } from "@t3tools/client-runtime/state/memory";
import { MemoryKind } from "@t3tools/contracts/memory";
import { T, useGT, useMessages } from "gt-react";
import { SearchIcon, XIcon } from "lucide-react";

import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle } from "../ui/toggle";

export type MemoryListFilter = Pick<
  MemoryFilter,
  "scopeType" | "kind" | "pinnedOnly" | "unreviewedOnly"
>;

/** An undefined field clears that filter. */
export type MemoryListFilterPatch = {
  [Key in keyof MemoryListFilter]: MemoryListFilter[Key] | undefined;
};

const ANY = "any" as const;
const SCOPE_TYPES = ["project", "path", "global"] as const;

export function MemoryFilters({
  query,
  filter,
  onQueryChange,
  onFilterChange,
}: {
  readonly query: string;
  readonly filter: MemoryListFilter;
  readonly onQueryChange: (query: string) => void;
  readonly onFilterChange: (patch: MemoryListFilterPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="space-y-2">
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        {/* Native search inputs clear on Escape even during IME composition. */}
        <InputGroupInput
          type="text"
          role="searchbox"
          enterKeyHint="search"
          autoComplete="off"
          aria-label={gt`Search memories`}
          placeholder={gt`Search memories`}
          value={query}
          onChange={(event) => onQueryChange(event.currentTarget.value)}
        />
        {query === "" ? null : (
          <InputGroupAddon align="inline-end">
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Clear search`}
              onClick={() => onQueryChange("")}
            >
              <XIcon aria-hidden />
            </Button>
          </InputGroupAddon>
        )}
      </InputGroup>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={filter.scopeType ?? ANY}
          onValueChange={(value) => {
            if (value !== null) onFilterChange({ scopeType: value === ANY ? undefined : value });
          }}
        >
          <SelectTrigger size="sm" className="w-40" aria-label={gt`Applies to`}>
            <SelectValue>
              {filter.scopeType === undefined
                ? gt({ context: "filter, wherever a memory applies" })`Anywhere`
                : m(MEMORY_SCOPE_LABELS[filter.scopeType])}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={ANY}>
              <T context="filter, wherever a memory applies">Anywhere</T>
            </SelectItem>
            {SCOPE_TYPES.map((scopeType) => (
              <SelectItem key={scopeType} value={scopeType}>
                {m(MEMORY_SCOPE_LABELS[scopeType])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          value={filter.kind ?? ANY}
          onValueChange={(value) => {
            if (value !== null) onFilterChange({ kind: value === ANY ? undefined : value });
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-36"
            aria-label={gt({ context: "kind of memory" })`Kind`}
          >
            <SelectValue>
              {filter.kind === undefined ? gt`Every kind` : m(MEMORY_KIND_LABELS[filter.kind])}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={ANY}>
              <T>Every kind</T>
            </SelectItem>
            {MemoryKind.literals.map((kind) => (
              <SelectItem key={kind} value={kind}>
                {m(MEMORY_KIND_LABELS[kind])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Toggle
          size="sm"
          variant="outline"
          pressed={filter.pinnedOnly === true}
          onPressedChange={(pinnedOnly) => onFilterChange({ pinnedOnly })}
        >
          <T context="filter, only pinned memories">Pinned</T>
        </Toggle>
        <Toggle
          size="sm"
          variant="outline"
          pressed={filter.unreviewedOnly === true}
          onPressedChange={(unreviewedOnly) => onFilterChange({ unreviewedOnly })}
        >
          <T context="filter, only memories nobody has reviewed yet">New</T>
        </Toggle>
      </div>
    </div>
  );
}
