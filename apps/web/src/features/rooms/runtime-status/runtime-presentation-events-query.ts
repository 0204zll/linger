import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRuntimePresentationEventPage } from "@/features/teamhub/teamhub-types";
import { roomRuntimePresentationEventsQueryKey } from "../room-queries";

type SequenceErrorReason =
  | "invalid_ordinal"
  | "cached_watermark_mismatch"
  | "non_contiguous_ordinal"
  | "page_did_not_advance"
  | "final_watermark_mismatch";

export class RuntimePresentationSequenceError extends Error {
  override readonly name = "RuntimePresentationSequenceError";

  constructor(
    readonly reason: SequenceErrorReason,
    message: string,
  ) {
    super(message);
  }
}

function parseOrdinal(value: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/u.test(value)) {
    throw new RuntimePresentationSequenceError(
      "invalid_ordinal",
      "Invalid Runtime presentation event ordinal.",
    );
  }
  return BigInt(value);
}

export function roomRuntimePresentationEventsQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  roomId: string,
  runStatusId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      collectRuntimePresentationEvents(
        client,
        roomId,
        runStatusId,
        undefined,
        signal,
      ),
    queryKey: roomRuntimePresentationEventsQueryKey(
      tenantId,
      roomId,
      runStatusId,
    ),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export async function collectRuntimePresentationEvents(
  client: Pick<TeamHubClient, "api">,
  roomId: string,
  runStatusId: string,
  previous?: TeamHubRuntimePresentationEventPage,
  signal?: AbortSignal,
): Promise<TeamHubRuntimePresentationEventPage> {
  const items: TeamHubRuntimePresentationEventPage["items"] = [
    ...(previous?.items ?? []),
  ];
  let after = previous ? previous.published_through_ordinal : "0";
  let cursor = parseOrdinal(after);
  const previousLast = items.at(-1);
  if (
    parseOrdinal(previousLast ? previousLast.event_ordinal : "0") !== cursor
  ) {
    throw new RuntimePresentationSequenceError(
      "cached_watermark_mismatch",
      "Cached Runtime presentation event sequence does not match its published watermark.",
    );
  }

  for (;;) {
    const page = await teamHubData(
      client.api.GET(
        "/v0/rooms/{roomId}/runs/{runId}/runtime-presentation-events",
        {
          params: {
            path: { roomId, runId: runStatusId },
            query: { after, limit: 200 },
          },
          signal,
        },
      ),
    );
    const watermark = parseOrdinal(page.published_through_ordinal);
    for (const record of page.items) {
      const ordinal = parseOrdinal(record.event_ordinal);
      if (ordinal !== cursor + 1n) {
        throw new RuntimePresentationSequenceError(
          "non_contiguous_ordinal",
          "Runtime presentation event sequence is not contiguous.",
        );
      }
      cursor = ordinal;
      items.push(record);
    }

    const last = page.items.at(-1)?.event_ordinal;
    if (!page.has_more) {
      if (watermark !== cursor) {
        throw new RuntimePresentationSequenceError(
          "final_watermark_mismatch",
          "Runtime presentation event page ended before its published watermark.",
        );
      }
      return {
        has_more: false,
        items,
        published_through_ordinal: page.published_through_ordinal,
      };
    }
    if (!last) {
      throw new RuntimePresentationSequenceError(
        "page_did_not_advance",
        "Runtime presentation event page did not advance.",
      );
    }
    after = last;
  }
}
