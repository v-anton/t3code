import type { ReactNode } from "react";

import { Kbd } from "./ui/kbd";

/** Keys and what they do, for a line of shortcuts. */
export function KeyHint({
  keys,
  children,
}: {
  readonly keys: ReadonlyArray<string>;
  readonly children: ReactNode;
}) {
  return (
    <span className="flex items-center gap-1">
      {keys.map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
      {children}
    </span>
  );
}
