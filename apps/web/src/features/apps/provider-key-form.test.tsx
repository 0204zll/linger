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

function StackedKeyHarness({
  save,
}: {
  save: (apiKey: string) => Promise<unknown>;
}) {
  const form = useProviderKeyForm({
    label: "Provider API key",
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
  it("allows toggling visibility on an unsaved draft and clears after saving", async () => {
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
