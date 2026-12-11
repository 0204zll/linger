import { describe, expect, it } from "vitest";

import type { TeamHubMessageActivityRecord } from "@/features/teamhub/teamhub-types";

import { indexToolCalls } from "./native-activity-records";

function call(ordinal: number): TeamHubMessageActivityRecord {
  return {
    category: "tool_call",
    native_type: "response_item.function_call",
    native_record: {
      payload: { name: "exec_command", arguments: '{"cmd":"check"}' },
    },
    ordinal,
    redacted_fields: [],
    tool_call_id: "shared",
    tool_name: "exec_command",
  };
}

function failedResult(ordinal: number): TeamHubMessageActivityRecord {
  return {
    category: "tool_result",
    native_type: "response_item.function_call_output",
    native_record: { payload: { exit_code: 1, output: "check failed" } },
    ordinal,
    redacted_fields: [],
    tool_call_id: "shared",
  };
}

describe("indexToolCalls", () => {
  it("pairs a reused ID separately for root and delegated calls in one turn", () => {
    function scoped(
      record: TeamHubMessageActivityRecord,
      parent: string | null,
    ) {
      return {
        ...record,
        turn_id: "turn",
        native_record: { ...record.native_record, parent_tool_use_id: parent },
      };
    }
    const root = scoped(call(0), null);
    const delegated = scoped(call(1), "sub-1");
    const rootResult = scoped(failedResult(2), null);
    const delegatedResult = scoped(failedResult(3), "sub-1");
    expect(
      indexToolCalls([root, delegated, rootResult, delegatedResult]),
    ).toMatchObject([
      { record: root, result: rootResult },
      { record: delegated, result: delegatedResult },
    ]);
  });

  it("preserves a pending retry with identical input after a failed result", () => {
    const first = call(0);
    const failure = failedResult(1);
    const retry = call(2);
    const indexed = indexToolCalls([first, failure, retry]);
    expect(indexed.map(({ record, result }) => [record, result])).toEqual([
      [first, failure],
      [retry, undefined],
    ]);
  });

  it("attaches a single result to calls replayed before it", () => {
    const first = call(0);
    const failure = failedResult(2);
    expect(indexToolCalls([first, call(1), failure])).toMatchObject([
      { record: first, result: failure },
    ]);
  });

  it("attaches an identical failure to the retry that contains the duplicate call", () => {
    const first = call(0);
    const failure = failedResult(1);
    const retry = call(2);
    const retryFailure = failedResult(4);
    const indexed = indexToolCalls([
      first,
      failure,
      retry,
      call(3),
      retryFailure,
    ]);
    expect(indexed.map(({ record, result }) => [record, result])).toEqual([
      [first, failure],
      [retry, retryFailure],
    ]);
  });

  it("folds a replay of a complete call and result pair", () => {
    const first = call(0);
    const failure = failedResult(1);
    expect(
      indexToolCalls([first, failure, call(2), failedResult(3)]),
    ).toMatchObject([{ record: first, result: failure }]);
  });
});
