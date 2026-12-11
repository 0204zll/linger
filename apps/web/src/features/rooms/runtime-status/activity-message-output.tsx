import { cn } from "@/lib/cn";

import { MessageMarkdown } from "../chat/message-markdown";

export function ActivityMessageOutput({
  className,
  text,
}: {
  className?: string;
  text: string;
}) {
  return (
    <li
      className={cn(
        "activity-stage-enter text-[15px] leading-[1.66] font-normal tracking-[-0.005em] break-words text-app-ink",
        className,
      )}
    >
      <MessageMarkdown
        authorKind="agent"
        body={text}
        variant="activity-output"
      />
    </li>
  );
}
