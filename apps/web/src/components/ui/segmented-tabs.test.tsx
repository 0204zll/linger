import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { SegmentedTabs } from "./segmented-tabs";

function Views() {
  const [value, setValue] = useState<"a" | "b" | "c">("a");
  return (
    <SegmentedTabs
      items={[
        { id: "a", label: "Accounts" },
        { id: "b", label: "Files" },
        { id: "c", label: "Another AI" },
      ]}
      label="Sources"
      onChange={setValue}
      value={value}
    />
  );
}

describe("SegmentedTabs", () => {
  it("moves selection and focus with the arrow keys, wrapping at the ends", () => {
    render(<Views />);
    const accounts = screen.getByRole("tab", { name: "Accounts" });
    expect(accounts).toHaveAttribute("aria-selected", "true");
    expect(accounts).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
      "tabindex",
      "-1",
    );

    accounts.focus();
    fireEvent.keyDown(accounts, { key: "ArrowRight" });
    const files = screen.getByRole("tab", { name: "Files" });
    expect(files).toHaveAttribute("aria-selected", "true");
    expect(files).toHaveFocus();

    fireEvent.keyDown(files, { key: "ArrowLeft" });
    fireEvent.keyDown(screen.getByRole("tab", { name: "Accounts" }), {
      key: "ArrowLeft",
    });
    expect(screen.getByRole("tab", { name: "Another AI" })).toHaveFocus();
  });

  it("does not change selection from a click or arrow key while disabled", () => {
    render(
      <SegmentedTabs
        disabled
        items={[
          { id: "a", label: "Accounts" },
          { id: "b", label: "Files" },
        ]}
        label="Sources"
        onChange={() => {
          throw new Error("disabled tabs must not change");
        }}
        value="a"
      />,
    );
    const accounts = screen.getByRole("tab", { name: "Accounts" });
    const files = screen.getByRole("tab", { name: "Files" });
    expect(accounts).toBeDisabled();
    expect(files).toBeDisabled();
    fireEvent.click(files);
    accounts.focus();
    fireEvent.keyDown(accounts, { key: "ArrowRight" });
    expect(accounts).toHaveAttribute("aria-selected", "true");
  });
});
