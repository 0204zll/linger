import type { QueryClient } from "@tanstack/react-query";

import { clearLastModelsComputer } from "@/features/local-models/last-models-computer";
import { clearAllChatNoticeDismissals } from "@/features/rooms/chat/chat-notice-dismissal";
import { clearRoomDrafts } from "@/features/rooms/room-drafts";
import { clearTeamHubQueries } from "@/features/rooms/room-queries";
import { clearGlobalSearchHistory } from "@/features/search/global-search-recent";
import { clearAllWikiRefreshDismissals } from "@/features/wiki/wiki-refresh-dismissal";

export function clearLocalAuthenticatedState(queryClient: QueryClient) {
  clearTeamHubQueries(queryClient);
  clearRoomDrafts();
  clearGlobalSearchHistory();
  clearLastModelsComputer();
  clearAllChatNoticeDismissals();
  clearAllWikiRefreshDismissals();
}
