import { useNavigate } from "react-router";

import { roomChatPath } from "@/features/search/global-search-model";

export function useOpenRoomMessage(tenantId: string) {
  const navigate = useNavigate();
  return (messageId: string, roomId: string) => {
    void navigate(
      `${roomChatPath(tenantId, roomId)}?message=${encodeURIComponent(messageId)}`,
    );
  };
}
