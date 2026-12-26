/** Which entry of a list the keyboard is on, as entries are worked through and leave. */

/**
 * Where focus goes once `from` is done with: the next open entry after it in the list as shown,
 * else the nearest open one before it, else nowhere.
 */
export function nextFocusKey(
  keys: ReadonlyArray<string>,
  from: string,
  isOpen: (key: string) => boolean,
): string | null {
  const at = keys.indexOf(from);
  if (at === -1) return keys.find(isOpen) ?? null;
  return keys.slice(at + 1).find(isOpen) ?? keys.slice(0, at).findLast(isOpen) ?? null;
}

/** The open entry `step` away from `from`, skipping the others; stays put at either end. */
export function stepFocusKey(
  keys: ReadonlyArray<string>,
  from: string | null,
  step: 1 | -1,
  isOpen: (key: string) => boolean,
): string | null {
  const open = keys.filter((key) => key === from || isOpen(key));
  const at = from === null ? -1 : open.indexOf(from);
  if (at === -1) return (step === 1 ? open[0] : open.at(-1)) ?? null;
  return open[Math.min(open.length - 1, Math.max(0, at + step))] ?? null;
}
