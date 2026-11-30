import { useState } from "react";

import { useT } from "@/i18n/use-translation";

import { ChatComposerNotice, ChatNoticeRetryButton } from "./chat-notice-bar";
import { composerMessages } from "./composer.messages";

interface RoomChatComposerNoticesProps {
  agentDirectoryError: boolean;
  errorKey?: number;
  onRetryAgents: () => void;
}

export function RoomChatComposerNotices({
  agentDirectoryError,
  errorKey = 0,
  onRetryAgents,
}: RoomChatComposerNoticesProps) {
  const t = useT();
  const [dismissedKey, setDismissedKey] = useState<number | undefined>();
  if (!agentDirectoryError && dismissedKey !== undefined) {
    setDismissedKey(undefined);
  }
  if (!agentDirectoryError || dismissedKey === errorKey) return null;
  return (
    <ChatComposerNotice
      action={<ChatNoticeRetryButton onClick={onRetryAgents} />}
      onDismiss={() => setDismissedKey(errorKey)}
      role="alert"
      tone="danger"
    >
      {t(composerMessages.agentsUnavailable)}
    </ChatComposerNotice>
  );
}
