import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RoomDocumentEditor } from "../room-document-comment-schema";
import { CanvasHeader, useCanvas } from "./canvas-header";

type Listener = (
  editor: RoomDocumentEditor,
  context: { getChanges: () => { source: { type: string } }[] },
) => void;

function fakeEditor(text: string) {
  const listeners = new Set<Listener>();
  const editor = {
    document: [
      {
        id: "block_canvas",
        type: "codeBlock",
        content: [{ type: "text", text, styles: {} }],
        children: [],
        props: {},
      },
    ],
    onChange: (listener: Listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    updateBlock: vi.fn((_id: string, update: { content: string }) => {
      editor.document[0]!.content = [
        { type: "text", text: update.content, styles: {} },
      ];
    }),
  };
  /** Notifies a change; with text, the header block first gets that text. */
  const change = (source: string, nextText?: string) =>
    act(() => {
      if (nextText !== undefined)
        editor.document[0]!.content = [
          { type: "text", text: nextText, styles: {} },
        ];
      for (const listener of listeners)
        listener(editor as unknown as RoomDocumentEditor, {
          getChanges: () => [{ source: { type: source } }],
        });
    });
  return {
    change,
    editor: editor as unknown as RoomDocumentEditor & typeof editor,
  };
}

function awarenessOf(size: number) {
  return {
    getStates: () => new Map(Array.from({ length: size }, (_, i) => [i, {}])),
  };
}

function Harness({
  awareness,
  editable = true,
  editor,
}: {
  awareness?: ReturnType<typeof awarenessOf>;
  editable?: boolean;
  editor: RoomDocumentEditor;
}) {
  const { agentEditing, canvas } = useCanvas(editor, awareness as never);
  return canvas ? (
    <CanvasHeader
      agentEditing={agentEditing}
      canvas={canvas}
      editable={editable}
      editor={editor}
    />
  ) : (
    <p>Not a canvas</p>
  );
}

afterEach(() => vi.useRealTimers());

describe("CanvasHeader", () => {
  it("renders Outlook mail fields and preserves the target when edited", () => {
    const { editor } = fakeEditor(
      "canvas: outlook\nto: lisa@acme.com\nsubject: Pricing\nstatus: editing",
    );
    render(<Harness editor={editor} />);
    expect(
      screen.getByRole("region", { name: "Outlook canvas" }),
    ).toBeVisible();
    fireEvent.change(screen.getByLabelText("To"), {
      target: { value: "bob@acme.com" },
    });
    fireEvent.blur(screen.getByLabelText("To"));
    expect(editor.updateBlock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        content: expect.stringContaining("canvas: outlook"),
      }),
    );
  });
  it("shows the target's fields and writes an edit back into the header block", () => {
    const { editor } = fakeEditor(
      "canvas: gmail\nto: lisa@acme.com\nsubject: Pricing\nstatus: editing",
    );
    render(<Harness editor={editor} />);

    expect(screen.getByRole("region", { name: "Gmail canvas" })).toBeVisible();
    expect(screen.getByLabelText("To")).toHaveValue("lisa@acme.com");
    expect(screen.getByLabelText("Cc")).toHaveValue("");
    const subject = screen.getByLabelText("Subject");
    expect(subject).toHaveClass("font-semibold");
    expect(
      subject.compareDocumentPosition(screen.getByLabelText("To")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.focus(subject);
    fireEvent.change(subject, { target: { value: "Pricing follow-up" } });
    fireEvent.keyDown(subject, { key: "Enter" });
    fireEvent.blur(subject);

    expect(editor.updateBlock).toHaveBeenCalledWith("block_canvas", {
      content:
        "canvas: gmail\nto: lisa@acme.com\ncc: \nsubject: Pricing follow-up\nstatus: editing",
    });
  });

  it("does not write a field the user left unchanged", () => {
    const { editor } = fakeEditor("canvas: gmail\nsubject: Pricing");
    render(<Harness editor={editor} />);
    const subject = screen.getByLabelText("Subject");
    fireEvent.focus(subject);
    fireEvent.blur(subject);
    expect(editor.updateBlock).not.toHaveBeenCalled();
  });

  it("keeps an Enter that picks an input method candidate from saving the field", () => {
    const { editor } = fakeEditor("canvas: gmail\nsubject: Pricing");
    render(<Harness editor={editor} />);
    const subject = screen.getByLabelText("Subject");
    fireEvent.focus(subject);
    fireEvent.change(subject, { target: { value: "Pricing follow-up" } });
    // Browsers report the Enter that picks a candidate as the 229 key code.
    const blur = vi.spyOn(subject, "blur");
    fireEvent.keyDown(subject, { key: "Enter", keyCode: 229 });
    expect(blur).not.toHaveBeenCalled();
    fireEvent.keyDown(subject, { key: "Enter" });
    expect(blur).toHaveBeenCalledTimes(1);
    expect(editor.updateBlock).not.toHaveBeenCalled();
  });

  it("links the delivered draft and is read-only without edit access", () => {
    const { editor } = fakeEditor(
      "canvas: gmail\nsubject: Pricing\nstatus: draft\nlink: https://mail.google.com/mail/#drafts",
    );
    render(<Harness editable={false} editor={editor} />);
    expect(screen.getByRole("link", { name: "Draft saved" })).toHaveAttribute(
      "href",
      "https://mail.google.com/mail/#drafts",
    );
    expect(screen.getByLabelText("Subject")).toHaveAttribute("readonly");
  });

  it("shows the Agent editing while remote changes arrive and nobody else is here", () => {
    vi.useFakeTimers();
    const { change, editor } = fakeEditor("canvas: gmail\nsubject: Pricing");
    render(<Harness awareness={awarenessOf(1)} editor={editor} />);

    change("local", "canvas: gmail\nsubject: Pricing!");
    expect(screen.queryByText("Agent is editing…")).not.toBeInTheDocument();
    change("yjs-remote", "canvas: gmail\nsubject: Pricing update");
    expect(screen.getByRole("status")).toHaveTextContent("Agent is editing…");
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.queryByText("Agent is editing…")).not.toBeInTheDocument();
  });

  it("keeps sent mail free of editing prompts when delivery status arrives remotely", () => {
    const { change, editor } = fakeEditor(
      "canvas: gmail\nsubject: Pricing\nstatus: draft",
    );
    render(
      <Harness editable={false} awareness={awarenessOf(1)} editor={editor} />,
    );
    change("yjs-remote", "canvas: gmail\nsubject: Pricing\nstatus: sent");
    expect(screen.getByText("Sent")).toBeVisible();
    expect(screen.queryByText("Agent is editing…")).toBeNull();
    expect(screen.getByLabelText("Cc")).toHaveAttribute("placeholder", "None");
  });

  it("does not credit the Agent with another person's edits", () => {
    const { change, editor } = fakeEditor("canvas: gmail\nsubject: Pricing");
    render(<Harness awareness={awarenessOf(2)} editor={editor} />);
    change("yjs-remote", "canvas: gmail\nsubject: Pricing update");
    expect(screen.queryByText("Agent is editing…")).not.toBeInTheDocument();
  });

  it("does not count the initial load or an unchanged sync as the Agent writing", () => {
    const { change, editor } = fakeEditor("");
    render(<Harness awareness={awarenessOf(1)} editor={editor} />);
    // The canvas content arrives from the server after the editor mounts.
    change("yjs-remote", "canvas: gmail\nsubject: Pricing");
    expect(screen.getByLabelText("Subject")).toHaveValue("Pricing");
    expect(screen.queryByText("Agent is editing…")).not.toBeInTheDocument();
    change("yjs-remote");
    expect(screen.queryByText("Agent is editing…")).not.toBeInTheDocument();
  });

  it("renders nothing special for an ordinary Document", () => {
    const { editor } = fakeEditor("const answer = 42;");
    render(<Harness editor={editor} />);
    expect(screen.getByText("Not a canvas")).toBeVisible();
  });

  it("auto-saves typed mail fields after a short pause without requiring blur", () => {
    vi.useFakeTimers();
    const { editor } = fakeEditor(
      "canvas: gmail\nto: \nsubject: Update\nstatus: editing",
    );
    render(<Harness editor={editor} />);
    const to = screen.getByLabelText("To");
    fireEvent.focus(to);
    fireEvent.change(to, { target: { value: "alice@acme.com" } });
    expect(editor.updateBlock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(editor.updateBlock).toHaveBeenCalledWith("block_canvas", {
      content: expect.stringContaining("to: alice@acme.com"),
    });
    expect(to).toHaveValue("alice@acme.com");
  });

  it("defers auto-save while IME composition is active", () => {
    vi.useFakeTimers();
    const { editor } = fakeEditor(
      "canvas: gmail\nto: \nsubject: \nstatus: editing",
    );
    render(<Harness editor={editor} />);
    const subject = screen.getByLabelText("Subject");
    fireEvent.focus(subject);
    fireEvent.compositionStart(subject);
    fireEvent.change(subject, { target: { value: "ni" } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(editor.updateBlock).not.toHaveBeenCalled();

    fireEvent.compositionEnd(subject, { target: { value: "notes" } });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(editor.updateBlock).toHaveBeenCalledWith("block_canvas", {
      content: expect.stringContaining("subject: notes"),
    });
  });

  it("reconciles remote updates on blur after a focused field has already auto-saved", () => {
    vi.useFakeTimers();
    const { change, editor } = fakeEditor(
      "canvas: gmail\nto: \nsubject: Update\nstatus: editing",
    );
    render(<Harness editor={editor} />);
    const to = screen.getByLabelText("To");
    fireEvent.focus(to);
    fireEvent.change(to, { target: { value: "alice@acme.com" } });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(editor.updateBlock).toHaveBeenCalledTimes(1);

    // Collaborator or Agent updates the field while focus stays on the input.
    change(
      "yjs-remote",
      "canvas: gmail\nto: bob@acme.com\nsubject: Update\nstatus: editing",
    );
    expect(to).toHaveValue("alice@acme.com");

    fireEvent.blur(to);
    expect(to).toHaveValue("bob@acme.com");
    expect(editor.updateBlock).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending debounced save if editing is disabled before the timer fires", () => {
    vi.useFakeTimers();
    const { editor } = fakeEditor(
      "canvas: gmail\nto: alice@acme.com\nsubject: Update\nstatus: editing",
    );
    const { rerender, unmount } = render(
      <Harness editable={true} editor={editor} />,
    );
    const to = screen.getByLabelText("To");
    fireEvent.focus(to);
    fireEvent.change(to, { target: { value: "bob@acme.com" } });

    rerender(<Harness editable={false} editor={editor} />);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    unmount();
    expect(editor.updateBlock).not.toHaveBeenCalled();
  });

  it("does not overwrite ordinary code on unmount when a collaborator replaces the canvas block before debounce fires", () => {
    vi.useFakeTimers();
    const { change, editor } = fakeEditor(
      "canvas: gmail\nto: \nsubject: Update\nstatus: editing",
    );
    render(<Harness editor={editor} />);
    const to = screen.getByLabelText("To");
    fireEvent.focus(to);
    fireEvent.change(to, { target: { value: "alice@acme.com" } });

    // Before the 300 ms debounce fires, a collaborator turns the same block into ordinary code,
    // causing the parent to unmount CanvasHeader.
    change("yjs-remote", "const answer = 42;");
    expect(screen.getByText("Not a canvas")).toBeVisible();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(editor.updateBlock).not.toHaveBeenCalled();
    expect(editor.document[0]?.content).toEqual([
      { styles: {}, text: "const answer = 42;", type: "text" },
    ]);
  });

  it("merges a debounced field save into the latest canvas fields without clobbering concurrent edits", () => {
    vi.useFakeTimers();
    const { change, editor } = fakeEditor(
      "canvas: gmail\nto: \nsubject: Original\nstatus: editing",
    );
    render(<Harness editor={editor} />);
    const to = screen.getByLabelText("To");
    fireEvent.focus(to);
    fireEvent.change(to, { target: { value: "alice@acme.com" } });

    // Collaborator updates Subject before the 300 ms debounce for To fires.
    change(
      "yjs-remote",
      "canvas: gmail\nto: \nsubject: Collaborator Subject\nstatus: editing",
    );
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(editor.updateBlock).toHaveBeenCalledWith("block_canvas", {
      content:
        "canvas: gmail\nto: alice@acme.com\ncc: \nsubject: Collaborator Subject\nstatus: editing",
    });
  });
});
