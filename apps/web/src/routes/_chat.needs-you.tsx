import { createFileRoute } from "@tanstack/react-router";

import { NeedsYouPage } from "../components/needsYou/NeedsYouPage";
import { readNeedsYouSearch } from "../components/needsYou/openNeedsYou";

export const Route = createFileRoute("/_chat/needs-you")({
  validateSearch: readNeedsYouSearch,
  component: NeedsYouPage,
});
