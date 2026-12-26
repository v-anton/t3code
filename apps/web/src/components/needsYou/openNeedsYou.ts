import type { AnyRouter } from "@tanstack/react-router";

export const isNeedsYouPath = (pathname: string) => /^\/needs-you\/?$/.test(pathname);

/** Asked for again on the page itself, the request it shows stays. */
export function openNeedsYou(router: AnyRouter): void {
  if (isNeedsYouPath(router.state.location.pathname)) return;
  void router.navigate({ to: "/needs-you" });
}

/** An entry's id is itself JSON, which the search parser reads as a list when it is not quoted. */
export const readNeedsYouSearch = ({
  entry,
}: Record<string, unknown>): { readonly entry?: string } =>
  typeof entry === "string"
    ? { entry }
    : Array.isArray(entry)
      ? { entry: JSON.stringify(entry) }
      : {};
