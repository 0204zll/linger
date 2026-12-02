import type { NotificationContextContributor } from "../inbox-source/types.js";
import {
  isTeamProtocolSnapshot,
  renderTeamProtocolReminder,
  type TeamProtocolSnapshot,
} from "../../prompt/inbox-notification.js";

/**
 * Collaboration context contributed to notification rendering: the Team
 * collaboration protocol reminder. First render and canonical replay share
 * the same input facts.
 */
export const contributeInboxNotificationContext: NotificationContextContributor =
  (input) => {
    const sections: string[] = [];
    const latestProtocol = input.messages.reduce<
      | {
          readonly pattern: string;
          readonly snapshot?: TeamProtocolSnapshot;
        }
      | undefined
    >((latest, message) => {
      const snapshot = isTeamProtocolSnapshot(message.teamProtocolSnapshot)
        ? message.teamProtocolSnapshot
        : undefined;
      const pattern = message.teamProtocol ?? snapshot?.pattern;
      return pattern ? { pattern, ...(snapshot ? { snapshot } : {}) } : latest;
    }, undefined);
    if (latestProtocol && input.inboxId.startsWith("room:")) {
      sections.push(
        renderTeamProtocolReminder(latestProtocol.pattern, {
          ...(latestProtocol.snapshot
            ? { snapshot: latestProtocol.snapshot }
            : {}),
          ...(input.initiatorActorId
            ? { recipientActorId: input.initiatorActorId }
            : {}),
        }),
      );
    }
    return sections;
  };
