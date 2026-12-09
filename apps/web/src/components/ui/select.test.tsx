import { fireEvent, render, screen, within } from "@testing-library/react";
import { createRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { Select, SelectItem } from "./select";
import { SelectPopup } from "./select-popup";
import { selectPopupFrame, selectPopupPosition } from "./select-popup-layout";

describe("Select", () => {
  it("renders its option list in a portal and commits a pointer selection", async () => {
    function Example() {
      const [value, setValue] = useState("");
      return (
        <Select
          aria-label="Runtime"
          onValueChange={setValue}
          placeholder="Choose a runtime"
          value={value}
        >
          <SelectItem value="codex">Codex</SelectItem>
          <SelectItem value="claude">Claude</SelectItem>
        </Select>
      );
    }

    render(<Example />);
    const trigger = screen.getByRole("combobox", { name: "Runtime" });
    expect(trigger).toHaveTextContent("Choose a runtime");

    fireEvent.click(trigger);
    const option = await screen.findByRole("option", { name: "Claude" });
    expect(option.closest("[data-select-portal]")?.parentElement).toBe(
      document.body,
    );
    fireEvent.click(option);

    expect(trigger).toHaveTextContent("Claude");
    expect(trigger).toHaveValue("claude");
  });

  it("keeps its option portal inside a modal dialog top layer", async () => {
    render(
      <dialog open>
        <Select aria-label="Runtime" onValueChange={vi.fn()} value="codex">
          <SelectItem value="codex">Codex - Ready</SelectItem>
          <SelectItem value="claude">Claude - Sign in required</SelectItem>
          <SelectItem disabled value="pi">
            Pi - Not installed
          </SelectItem>
        </Select>
      </dialog>,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Runtime" }));

    const dialog = screen.getByRole("dialog");
    expect(
      await within(dialog).findByRole("option", {
        name: "Claude - Sign in required",
      }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("option", { name: "Pi - Not installed" }),
    ).toBeDisabled();
    expect(dialog.querySelector("[data-select-portal]")).not.toBeNull();
  });

  it("supports keyboard selection and disabled triggers", async () => {
    const onValueChange = vi.fn();
    const { rerender } = render(
      <Select aria-label="Model" onValueChange={onValueChange} value="first">
        <SelectItem value="first">First</SelectItem>
        <SelectItem separated value="second">
          Second
        </SelectItem>
      </Select>,
    );
    const trigger = screen.getByRole("combobox", { name: "Model" });

    fireEvent.click(trigger);
    const second = await screen.findByRole("option", { name: "Second" });
    const divider = second.previousElementSibling;
    expect(divider).toHaveAttribute("data-select-separator");
    expect(divider).toHaveClass("shrink-0");
    expect(second.querySelector("[data-select-separator]")).toBeNull();
    const first = screen.getByRole("option", { name: "First" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("second");

    rerender(
      <Select
        aria-label="Model"
        disabled
        onValueChange={onValueChange}
        value="first"
      >
        <SelectItem value="first">First</SelectItem>
      </Select>,
    );
    expect(screen.getByRole("combobox", { name: "Model" })).toBeDisabled();
  });

  it("sizes the option list to the trigger and stays attached below until the real menu height is known", () => {
    expect(
      selectPopupPosition(
        { left: 24, top: 80, right: 224, bottom: 112, width: 200 },
        { width: 400, height: 720 },
      ),
    ).toEqual({ left: 24, top: 116, width: 200 });
    expect(
      selectPopupPosition(
        { left: 80, top: 400, right: 280, bottom: 432, width: 200 },
        { width: 400, height: 500 },
      ),
    ).toEqual({ left: 80, top: 436, width: 200 });
    expect(
      selectPopupPosition(
        { left: 80, top: 400, right: 280, bottom: 432, width: 200 },
        { width: 400, height: 500 },
        200,
      ),
    ).toEqual({ left: 80, top: 196, width: 200 });
  });

  it("supports custom widths and auto right-edge alignment clamped inside narrow viewports", () => {
    // Trigger in right half of desktop viewport: aligns right edge to trigger.right.
    expect(
      selectPopupPosition(
        { left: 960, top: 64, right: 1080, bottom: 92, width: 120 },
        { width: 1280, height: 800 },
        360,
        { align: "auto", width: 320 },
      ),
    ).toEqual({ left: 760, top: 96, width: 320 });

    // Trigger in left half of 375px mobile viewport: aligns left and stays inside 8px gutters.
    const mobile = selectPopupPosition(
      { left: 16, top: 232, right: 136, bottom: 260, width: 120 },
      { width: 375, height: 812 },
      360,
      { align: "auto", width: 320 },
    );
    expect(mobile.left).toBe(16);
    expect(mobile.left + mobile.width).toBeLessThanOrEqual(375 - 8);
  });

  it("converts trigger coordinates into a dialog containing block", () => {
    expect(
      selectPopupFrame(
        { left: 140, top: 220, right: 340, bottom: 252, width: 200 },
        { height: 600, left: 24, top: 16, width: 800 },
        { height: 900, width: 1200 },
      ),
    ).toEqual({
      trigger: { bottom: 236, left: 116, right: 316, top: 204, width: 200 },
      viewport: { height: 600, width: 800 },
    });
  });

  it("truncates long trigger and option labels without changing control width", async () => {
    render(
      <Select aria-label="Workspace" onValueChange={vi.fn()} value="long">
        <SelectItem value="long">
          A workspace name that is intentionally much longer than the control
        </SelectItem>
      </Select>,
    );

    expect(
      screen
        .getByRole("combobox", { name: "Workspace" })
        .querySelector(".truncate"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: "Workspace" }));
    expect(
      (await screen.findByRole("option")).querySelector(".truncate"),
    ).toBeInTheDocument();
  });

  it("does not resubscribe the outside pointer listener when its close callback changes", () => {
    const triggerRef = createRef<HTMLButtonElement>();
    const options = [{ children: "First", value: "first" }];
    const addListener = vi.spyOn(document, "addEventListener");
    const removeListener = vi.spyOn(document, "removeEventListener");
    const { rerender } = render(
      <>
        <button ref={triggerRef} type="button" />
        <SelectPopup
          id="model-options"
          onChoose={vi.fn()}
          onClose={vi.fn()}
          options={options}
          triggerRef={triggerRef}
          value="first"
        />
      </>,
    );
    addListener.mockClear();
    removeListener.mockClear();

    rerender(
      <>
        <button ref={triggerRef} type="button" />
        <SelectPopup
          id="model-options"
          onChoose={vi.fn()}
          onClose={vi.fn()}
          options={options}
          triggerRef={triggerRef}
          value="first"
        />
      </>,
    );

    expect(addListener).not.toHaveBeenCalledWith(
      "pointerdown",
      expect.any(Function),
      true,
    );
    expect(removeListener).not.toHaveBeenCalledWith(
      "pointerdown",
      expect.any(Function),
      true,
    );
  });

  it("dismisses on outside pointerdown and suppresses the paired click without blocking the next click", async () => {
    const onOutsideClick = vi.fn();
    render(
      <div>
        <Select aria-label="Model" onValueChange={vi.fn()} value="first">
          <SelectItem value="first">First</SelectItem>
          <SelectItem value="second">Second</SelectItem>
        </Select>
        <button onClick={onOutsideClick} type="button">
          Cancel
        </button>
      </div>,
    );

    const trigger = screen.getByRole("combobox", { name: "Model" });
    const cancel = screen.getByRole("button", { name: "Cancel" });

    fireEvent.click(trigger);
    await screen.findByRole("listbox");

    // Full pointer press-and-release outside dismisses the popup and swallows
    // the paired click so Cancel is not activated by the dismissal gesture.
    fireEvent.pointerDown(cancel, { button: 0, pointerId: 1 });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.pointerUp(cancel, { button: 0, pointerId: 1 });
    fireEvent.click(cancel, { button: 0 });
    expect(onOutsideClick).not.toHaveBeenCalled();

    // A subsequent click on the same button proceeds normally.
    fireEvent.pointerDown(cancel, { button: 0, pointerId: 2 });
    fireEvent.pointerUp(cancel, { button: 0, pointerId: 2 });
    fireEvent.click(cancel, { button: 0 });
    expect(onOutsideClick).toHaveBeenCalledTimes(1);
  });

  it("suppresses wrapping label activation so clicking a parent label dismisses without reopening", async () => {
    render(
      <label className="block" htmlFor="labeled-model">
        <span>Model</span>
        <Select
          aria-label="Model"
          id="labeled-model"
          onValueChange={vi.fn()}
          value="first"
        >
          <SelectItem value="first">First</SelectItem>
          <SelectItem value="second">Second</SelectItem>
        </Select>
      </label>,
    );

    const trigger = screen.getByRole("combobox", { name: "Model" });
    const heading = screen.getByText("Model");

    // Verify native <label> click forwarding activates the trigger when closed.
    fireEvent.click(heading);
    await screen.findByRole("listbox");

    // Clicking the parent <label> while open closes the popup and suppresses
    // label activation so the dropdown does not immediately reopen.
    fireEvent.pointerDown(heading, { button: 0, pointerId: 1 });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.pointerUp(heading, { button: 0, pointerId: 1 });
    fireEvent.click(heading, { button: 0 });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("toggles closed cleanly when clicking the trigger itself while open", async () => {
    render(
      <Select aria-label="Model" onValueChange={vi.fn()} value="first">
        <SelectItem value="first">First</SelectItem>
        <SelectItem value="second">Second</SelectItem>
      </Select>,
    );

    const trigger = screen.getByRole("combobox", { name: "Model" });
    fireEvent.click(trigger);
    await screen.findByRole("listbox");

    fireEvent.pointerDown(trigger, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(trigger, { button: 0, pointerId: 1 });
    fireEvent.click(trigger, { button: 0 });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
  });

  it("closes on outside right-click without suppressing a subsequent left click", async () => {
    const onOutsideClick = vi.fn();
    render(
      <div>
        <Select aria-label="Model" onValueChange={vi.fn()} value="first">
          <SelectItem value="first">First</SelectItem>
          <SelectItem value="second">Second</SelectItem>
        </Select>
        <button onClick={onOutsideClick} type="button">
          Save
        </button>
      </div>,
    );

    const trigger = screen.getByRole("combobox", { name: "Model" });
    const save = screen.getByRole("button", { name: "Save" });

    fireEvent.click(trigger);
    await screen.findByRole("listbox");

    fireEvent.pointerDown(save, { button: 2, pointerId: 1 });
    expect(screen.queryByRole("listbox")).toBeNull();

    // Even a bare click without a preceding pointerdown must not be swallowed.
    fireEvent.click(save, { button: 0 });
    expect(onOutsideClick).toHaveBeenCalledTimes(1);
  });

  it("does not suppress a later click after pointercancel or synthetic pointerdown on document.body", async () => {
    const onOutsideClick = vi.fn();
    render(
      <div>
        <Select aria-label="Model" onValueChange={vi.fn()} value="first">
          <SelectItem value="first">First</SelectItem>
          <SelectItem value="second">Second</SelectItem>
        </Select>
        <button onClick={onOutsideClick} type="button">
          Action
        </button>
      </div>,
    );

    const trigger = screen.getByRole("combobox", { name: "Model" });
    const action = screen.getByRole("button", { name: "Action" });

    // Cancelled pointer gesture releases suppression immediately.
    fireEvent.click(trigger);
    await screen.findByRole("listbox");
    fireEvent.pointerDown(action, { button: 0, pointerId: 1 });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.pointerCancel(action, { pointerId: 1 });
    fireEvent.click(action, { button: 0 });
    expect(onOutsideClick).toHaveBeenCalledTimes(1);

    // A synthetic pointerdown on document.body without pointerup does not eat
    // a later click on an unrelated descendant button.
    fireEvent.click(trigger);
    await screen.findByRole("listbox");
    fireEvent.pointerDown(document.body, { button: 0 });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(action, { button: 0 });
    expect(onOutsideClick).toHaveBeenCalledTimes(2);
  });

  it("anchors wide option popups to the trigger right edge without overflowing the viewport", () => {
    const triggerRef = createRef<HTMLButtonElement>();
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 860,
    });
    const offsetWidthSpy = vi
      .spyOn(HTMLElement.prototype, "offsetWidth", "get")
      .mockReturnValue(420);
    try {
      render(
        <>
          <button ref={triggerRef} type="button">
            UD-Q4_K_XL
          </button>
          <SelectPopup
            align="right"
            id="wide-options"
            onChoose={vi.fn()}
            onClose={vi.fn()}
            options={[
              {
                children:
                  "UD-Q4_K_XL · PolyStrata · 17 GB · 21.1 GB VRAM + 5.7 GB RAM · Recommended",
                value: "q4-poly",
              },
            ]}
            triggerRef={triggerRef}
            value="q4-poly"
          />
        </>,
      );
      vi.spyOn(triggerRef.current!, "getBoundingClientRect").mockReturnValue({
        bottom: 400,
        height: 28,
        left: 960,
        right: 1070,
        toJSON: () => ({}),
        top: 372,
        width: 110,
        x: 960,
        y: 372,
      });
      fireEvent(window, new Event("resize"));
      const portal = document.querySelector("[data-select-portal]")!;
      expect((portal as HTMLElement).style.left).toBe("650px");
      expect((portal as HTMLElement).style.minWidth).toBe("110px");
      expect((portal as HTMLElement).style.maxWidth).toBe("1264px");
    } finally {
      offsetWidthSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("disables itself and never mounts an empty popup when no options are provided", () => {
    const { rerender } = render(
      <Select
        aria-label="Model"
        onValueChange={vi.fn()}
        placeholder="No models available"
        value=""
      >
        {null}
      </Select>,
    );
    const trigger = screen.getByRole("combobox", { name: "Model" });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveTextContent("No models available");
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(document.querySelector("[data-select-portal]")).toBeNull();

    // Repopulating options re-enables the trigger without popping open unprompted.
    rerender(
      <Select
        aria-label="Model"
        onValueChange={vi.fn()}
        placeholder="No models available"
        value="gpt-5"
      >
        <SelectItem value="gpt-5">GPT-5</SelectItem>
      </Select>,
    );
    expect(trigger).toBeEnabled();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});
