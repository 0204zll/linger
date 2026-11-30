import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Login01Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { Button } from "@/components/ui/button";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoom } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { ChatComposerNotice, ChatSoftBanner } from "./chat/chat-notice-bar";
import { chatMessages } from "./chat/chat.messages";
import {
  roomQueryKey,
  roomQueryOptions,
  roomQueriesKey,
  roomMessagesQueryKey,
  tenantRoomsQueryKey,
} from "./room-queries";

export function useRoomParticipation(room: TeamHubRoom) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (status: "joined" | "left") =>
      teamHubData(
        client.api.PUT("/v0/rooms/{roomId}/participation", {
          params: { path: { roomId: room.parent_room_id ?? room.id } },
          body: { status },
        }),
      ),
    onSuccess: async (updated) => {
      queryClient.setQueryData(
        roomQueryKey(room.tenant_id, updated.id),
        updated,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: roomQueriesKey(room.tenant_id),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantRoomsQueryKey(room.tenant_id),
        }),
        queryClient.invalidateQueries({
          queryKey: roomMessagesQueryKey(room.tenant_id, room.id),
        }),
      ]);
    },
  });
}

export function RoomRejoinBanner({ room }: { room: TeamHubRoom }) {
  const { client } = useTeamHubRuntime();
  const parent = useQuery({
    ...roomQueryOptions(client, room.tenant_id, room.parent_room_id ?? room.id),
    enabled: Boolean(room.parent_room_id),
  });
  const join = useRoomParticipation(room);
  const t = useT();
  const roomName = parent.data?.name ?? room.name;
  return (
    <div className="shrink-0 px-3 py-2">
      {join.error ? (
        <ChatComposerNotice className="mb-1" role="alert" tone="danger">
          {join.error.message}
        </ChatComposerNotice>
      ) : null}
      <ChatSoftBanner
        action={
          <Button
            disabled={join.isPending}
            onClick={() => join.mutate("joined")}
            size="default"
            tone="primary"
          >
            <Icon icon={Login01Icon} size={14} />
            {join.isPending
              ? t(chatMessages.joining)
              : t(chatMessages.joinRoom, { name: roomName })}
          </Button>
        }
        role="status"
      >
        <span className="text-app-muted">{t(chatMessages.leftRoom)}</span>
      </ChatSoftBanner>
    </div>
  );
}
