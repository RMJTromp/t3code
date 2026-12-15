import { createFileRoute } from "@tanstack/react-router";

import { InboxPage } from "../fork/inbox/InboxPage";
import { inboxSearchFromUrl } from "../fork/inbox/search";

export const Route = createFileRoute("/_chat/inbox")({
  validateSearch: inboxSearchFromUrl,
  component: InboxPage,
});
