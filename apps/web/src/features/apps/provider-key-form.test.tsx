// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useProviderKeyForm } from "./provider-key-form";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function InlineKeyHarness({
  hasSavedKey = true,
  readOnly = false,
  save,
}: {
  hasSavedKey?: boolean;
  readOnly?: boolean;
  save: (apiKey: string) => Promise<unknown>;
}) {
  const form = useProviderKeyForm({
    describeError: (error) => error.message,
    hasSavedKey,
    label: "Provider API key",
    layout: "inline",
    readOnly,
    save,
  });
  return (
    <div>
      <button onClick={() => form.hide()} type="button">
        Collapse
      </button>
      {form.fields}
    </div>
  );
}

function StackedKeyHarness({
  save,
}: {
  save: (apiKey: string) => Promise<unknown>;
}) {
  const form = useProviderKeyForm({
    label: "Provider API key",
    layout: "stacked",
    save,
  });
  return (
    <div>
      {form.fields}
      {form.actions}
    </div>
  );
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

describe("useProviderKeyForm", () => {
  it("keeps stored inline keys write-only behind a mask and resets draft, edit mode, visibility, and errors on hide()", async () => {
    const save = vi.fn().mockRejectedValue(new Error("Key rejected"));
    renderWithQuery(<InlineKeyHarness hasSavedKey save={save} />);

    const input = screen.getByLabelText("Provider API key");
    expect(input).toHaveAttribute("readonly");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("placeholder", "••••••••••••");
    expect(input).toHaveValue("");
    // Stored keys never expose a Show API key reveal button before edit mode.
    expect(screen.queryByRole("button", { name: "Show API key" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit API key" })).toBeEnabled();

    // Enter edit mode, type a draft, reveal the unsaved draft, and trigger a save error.
    fireEvent.click(screen.getByRole("button", { name: "Edit API key" }));
    expect(input).not.toHaveAttribute("readonly");
    fireEvent.change(input, { target: { value: "bad-draft-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Show API key" }));
    expect(input).toHaveAttribute("type", "text");
    expect(input).toHaveValue("bad-draft-key");

    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Key rejected");

    // Collapsing via hide() must clear draft, edit mode, visibility, and error.
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    expect(input).toHaveAttribute("readonly");
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Hide API key" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show API key" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit API key" })).toBeEnabled();
  });

  it("allows toggling visibility on an unsaved stacked draft and clears after saving", async () => {
    const save = vi.fn().mockResolvedValue({ ok: true });
    renderWithQuery(<StackedKeyHarness save={save} />);

    const input = screen.getByLabelText("Provider API key");
    expect(input).toHaveAttribute("type", "password");
    fireEvent.change(input, { target: { value: "fresh-key-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Show API key" }));
    expect(input).toHaveAttribute("type", "text");

    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("fresh-key-123"));
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("type", "password");
  });
});
