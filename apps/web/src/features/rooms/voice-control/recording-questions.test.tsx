import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { RecordingAnswers, RecordingAskBox } from "./recording-questions";

it("reveals a new question and its answer without pulling a reader away from history", () => {
  const props = {
    items: [],
    onRetry: vi.fn(),
    onRetryTask: vi.fn(),
    recordingStartMs: 0,
    taskState: () => undefined,
  };
  const { rerender } = render(<RecordingAnswers {...props} />);
  const list = screen.getByRole("list", {
    name: "Answers about this recording",
  });
  Object.defineProperties(list, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 200 },
  });
  list.scrollTop = 0;
  fireEvent.scroll(list);
  rerender(
    <RecordingAnswers
      {...props}
      pending={{ question: "What happened?", failed: false }}
    />,
  );
  expect(list.scrollTop).toBe(1000);

  Object.defineProperty(list, "scrollHeight", {
    configurable: true,
    value: 1200,
  });
  const answer = {
    id: "q1",
    kind: "answer" as const,
    question: "What happened?",
    answer: "A result",
    answered: true,
    cutoff_offset_ms: 0,
    sources: [],
    created_at: "2026-11-05T00:00:00Z",
  };
  rerender(<RecordingAnswers {...props} items={[answer]} />);
  expect(list.scrollTop).toBe(1200);

  list.scrollTop = 100;
  fireEvent.scroll(list);
  Object.defineProperty(list, "scrollHeight", {
    configurable: true,
    value: 1400,
  });
  rerender(
    <RecordingAnswers {...props} items={[answer, { ...answer, id: "q2" }]} />,
  );
  expect(list.scrollTop).toBe(100);
});

it("keeps an Enter that picks an input method candidate from sending the question", () => {
  const onAsk = vi.fn();
  render(<RecordingAskBox busy={false} onAsk={onAsk} />);
  const box = screen.getByLabelText("Ask about this recording");
  fireEvent.change(box, { target: { value: "what happened" } });
  // Browsers report the Enter that picks a candidate as the 229 key code.
  fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
  expect(onAsk).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: "Enter" });
  expect(onAsk).toHaveBeenCalledWith("what happened");
});

it("renders answered and unanswered replies in the same body text color", () => {
  const base = {
    kind: "answer" as const,
    cutoff_offset_ms: 0,
    sources: [],
    created_at: "2026-11-05T00:00:00Z",
  };
  render(
    <RecordingAnswers
      items={[
        {
          ...base,
          id: "q1",
          question: "First?",
          answer: "Answered reply",
          answered: true,
        },
        {
          ...base,
          id: "q2",
          question: "Second?",
          answer: "Unanswered reply",
          answered: false,
        },
      ]}
      onRetry={vi.fn()}
      onRetryTask={vi.fn()}
      recordingStartMs={0}
      taskState={() => undefined}
    />,
  );
  expect(screen.getByText("Answered reply")).toHaveClass("text-app-body");
  expect(screen.getByText("Unanswered reply")).toHaveClass("text-app-body");
  expect(screen.getByText("Unanswered reply")).not.toHaveClass(
    "text-app-muted",
  );
});
