import { EventEmitter } from "node:events";
import path from "node:path";

import { translator } from "../i18n/language.js";
import { describe, expect, it, vi } from "vitest";

import {
  attachContentContextMenu,
  buildContextMenuTemplate,
  isCopyableLinkUrl,
  isSaveableImageUrl,
  resolveImageSaveFilename,
  saveImageFromContextMenu,
  type ContextMenuInput,
} from "./context-menu.js";

const identityT = translator("en");

function baseParams(
  overrides: Partial<ContextMenuInput> = {},
): ContextMenuInput {
  return {
    altText: "",
    editFlags: {
      canUndo: false,
      canRedo: false,
      canCut: false,
      canCopy: false,
      canPaste: false,
      canDelete: false,
      canSelectAll: true,
      canEditRichly: false,
    },
    hasImageContents: false,
    isEditable: false,
    linkURL: "",
    mediaType: "none",
    selectionText: "",
    srcURL: "",
    suggestedFilename: "",
    x: 120,
    y: 240,
    ...overrides,
  };
}

describe("context-menu URL & filename helpers", () => {
  it("allows safe image URLs and rejects unsafe schemes and non-image data URLs", () => {
    expect(isSaveableImageUrl("blob:http://127.0.0.1:3000/abc-123")).toBe(true);
    expect(isSaveableImageUrl("data:image/png;base64,AAAA")).toBe(true);
    expect(isSaveableImageUrl("data:text/html,<script>alert(1)</script>")).toBe(
      false,
    );
    expect(isSaveableImageUrl("https://example.com/a.png")).toBe(true);
    expect(isSaveableImageUrl("file:///etc/passwd")).toBe(false);
    expect(isSaveableImageUrl("app://offline/logo.png")).toBe(false);
    expect(isSaveableImageUrl("javascript:alert(1)")).toBe(false);
    expect(isSaveableImageUrl("")).toBe(false);

    expect(isCopyableLinkUrl("https://linger.example.com/room")).toBe(true);
    expect(isCopyableLinkUrl("file:///tmp/secret")).toBe(false);
    expect(isCopyableLinkUrl("javascript:void(0)")).toBe(false);
  });

  it("prefers real image filenames over blob UUIDs, preserves extensions, and sanitizes traversal", () => {
    expect(
      resolveImageSaveFilename(
        "d3f12a8b-0c5a-4b9a-9f12-112233445566",
        "01-chat-preview.png",
        "image/png",
      ),
    ).toBe("01-chat-preview.png");
    expect(
      resolveImageSaveFilename(
        "d3f12a8b-0c5a-4b9a-9f12-112233445566",
        "Architecture diagram v1.2",
        "image/png",
      ),
    ).toBe("Architecture diagram v1.2.png");
    expect(resolveImageSaveFilename("../../etc/passwd", "", "image/webp")).toBe(
      "passwd.webp",
    );
    expect(resolveImageSaveFilename("", "screenshot", "image/jpeg")).toBe(
      "screenshot.jpg",
    );
    expect(resolveImageSaveFilename("", "", undefined)).toBe("image.png");
    const longName = `${"a".repeat(200)}.png`;
    const resolvedLong = resolveImageSaveFilename("", longName, "image/png");
    expect(resolvedLong.endsWith(".png")).toBe(true);
    expect(resolvedLong.length).toBeLessThanOrEqual(160);
  });
});

describe("buildContextMenuTemplate", () => {
  it("offers Copy Image and Save Image As… for inline and enlarged chat images", () => {
    const actions = {
      copyImage: vi.fn(),
      saveImage: vi.fn(),
      copyLink: vi.fn(),
    };
    const template = buildContextMenuTemplate(
      baseParams({
        altText: "photo.png",
        hasImageContents: true,
        mediaType: "image",
        srcURL: "blob:http://127.0.0.1:3000/photo-id",
      }),
      actions,
      identityT,
    );
    expect(template.map((item) => item.label)).toEqual([
      "Copy Image",
      "Save Image As…",
    ]);
    template[0]!.click?.(
      undefined as never,
      undefined as never,
      undefined as never,
    );
    template[1]!.click?.(
      undefined as never,
      undefined as never,
      undefined as never,
    );
    expect(actions.copyImage).toHaveBeenCalledOnce();
    expect(actions.saveImage).toHaveBeenCalledOnce();
  });

  it("omits Save Image As… for non-saveable image schemes", () => {
    const template = buildContextMenuTemplate(
      baseParams({
        hasImageContents: true,
        mediaType: "image",
        srcURL: "file:///tmp/local.png",
      }),
      { copyImage: vi.fn(), saveImage: vi.fn(), copyLink: vi.fn() },
      identityT,
    );
    expect(template.map((item) => item.label)).toEqual(["Copy Image"]);
  });

  it("separates image and link groups when right-clicking a linked image", () => {
    const copyLink = vi.fn();
    const template = buildContextMenuTemplate(
      baseParams({
        hasImageContents: true,
        linkURL: "https://example.com/docs",
        mediaType: "image",
        srcURL: "https://example.com/preview.png",
      }),
      { copyImage: vi.fn(), saveImage: vi.fn(), copyLink },
      identityT,
    );
    expect(template.map((item) => item.label ?? item.type)).toEqual([
      "Copy Image",
      "Save Image As…",
      "separator",
      "Copy Link Address",
    ]);
    template[3]!.click?.(
      undefined as never,
      undefined as never,
      undefined as never,
    );
    expect(copyLink).toHaveBeenCalledWith("https://example.com/docs");
  });

  it("offers standard editing actions in editable fields and Copy for text selections", () => {
    const editableTemplate = buildContextMenuTemplate(
      baseParams({
        isEditable: true,
        editFlags: {
          canUndo: false,
          canRedo: false,
          canCut: true,
          canCopy: true,
          canPaste: true,
          canDelete: true,
          canSelectAll: true,
          canEditRichly: false,
        },
      }),
      { copyImage: vi.fn(), saveImage: vi.fn(), copyLink: vi.fn() },
      identityT,
    );
    expect(editableTemplate.map((item) => item.role)).toEqual([
      "cut",
      "copy",
      "paste",
      "selectAll",
    ]);

    const selectionTemplate = buildContextMenuTemplate(
      baseParams({
        selectionText: "hello world",
        editFlags: {
          canUndo: false,
          canRedo: false,
          canCut: false,
          canCopy: true,
          canPaste: false,
          canDelete: false,
          canSelectAll: false,
          canEditRichly: false,
        },
      }),
      { copyImage: vi.fn(), saveImage: vi.fn(), copyLink: vi.fn() },
      identityT,
    );
    expect(selectionTemplate.map((item) => item.role)).toEqual(["copy"]);
  });

  it("returns an empty template on blank space so no empty menu appears", () => {
    const template = buildContextMenuTemplate(
      baseParams(),
      { copyImage: vi.fn(), saveImage: vi.fn(), copyLink: vi.fn() },
      identityT,
    );
    expect(template).toEqual([]);
  });
});

describe("saveImageFromContextMenu", () => {
  it("prefers altText over Chromium synthetic <uuid>.png and download.png for blob:/data: URLs and sets dialog title", () => {
    const sess = new EventEmitter();
    const downloadURL = vi.fn((url: string) => {
      const setSaveDialogOptions = vi.fn();
      const syntheticName = url.startsWith("data:")
        ? "download.png"
        : "d3f12a8b-0c5a-4b9a-9f12-112233445566.png";
      sess.emit(
        "will-download",
        {},
        {
          getURL: () => url,
          getURLChain: () => [url],
          getFilename: () => syntheticName,
          getMimeType: () => "image/png",
          setSaveDialogOptions,
        },
      );
      expect(setSaveDialogOptions).toHaveBeenCalledExactlyOnceWith({
        defaultPath: path.join(
          "/Users/test/Downloads",
          url.startsWith("data:") ? "snapshot.png" : "chat-photo.png",
        ),
        title: "Save Image As",
      });
    });

    saveImageFromContextMenu(
      {
        downloadURL,
        isDestroyed: () => false,
        session: sess as never,
      },
      {
        altText: "chat-photo.png",
        srcURL: "blob:http://127.0.0.1:3000/blob-uuid",
        suggestedFilename: "",
      },
      "/Users/test/Downloads",
      "Save Image As",
    );

    saveImageFromContextMenu(
      {
        downloadURL,
        isDestroyed: () => false,
        session: sess as never,
      },
      {
        altText: "snapshot.png",
        srcURL: "data:image/png;base64,AAAA",
        suggestedFilename: "",
      },
      "/Users/test/Downloads",
      "Save Image As",
    );

    expect(downloadURL).toHaveBeenCalledTimes(2);
    expect(sess.listenerCount("will-download")).toBe(0);
  });

  it("matches redirected image downloads via getURLChain and cleans up when downloadURL throws", () => {
    const sess = new EventEmitter();
    const setSaveDialogOptions = vi.fn();
    const downloadURL = vi.fn((url: string) => {
      sess.emit(
        "will-download",
        {},
        {
          getURL: () => "https://cdn.example.com/final.webp",
          getURLChain: () => [url, "https://cdn.example.com/final.webp"],
          getFilename: () => "final.webp",
          getMimeType: () => "image/webp",
          setSaveDialogOptions,
        },
      );
    });

    saveImageFromContextMenu(
      {
        downloadURL,
        isDestroyed: () => false,
        session: sess as never,
      },
      {
        altText: "",
        srcURL: "https://example.com/image-redirect",
        suggestedFilename: "",
      },
      "/Users/test/Downloads",
    );
    expect(setSaveDialogOptions).toHaveBeenCalledExactlyOnceWith({
      defaultPath: path.join("/Users/test/Downloads", "final.webp"),
    });
    expect(sess.listenerCount("will-download")).toBe(0);

    saveImageFromContextMenu(
      {
        downloadURL: () => {
          throw new Error("failed");
        },
        isDestroyed: () => false,
        session: sess as never,
      },
      {
        altText: "a.png",
        srcURL: "https://example.com/a.png",
        suggestedFilename: "",
      },
      "/Users/test/Downloads",
    );
    expect(sess.listenerCount("will-download")).toBe(0);
  });
});

describe("attachContentContextMenu", () => {
  it("invokes copyImageAt, Save Image As, and Copy Link through injected Electron callbacks", () => {
    const contents = Object.assign(new EventEmitter(), {
      copyImageAt: vi.fn(),
      downloadURL: vi.fn(),
      isDestroyed: () => false,
      session: new EventEmitter(),
    });
    const popupMenu = vi.fn();
    const writeClipboardText = vi.fn();
    const fakeWindow = { isDestroyed: () => false };

    attachContentContextMenu({
      contents: contents as never,
      getWindow: () => fakeWindow as never,
      getT: () => identityT,
      popupMenu,
      writeClipboardText,
      getDownloadsDir: () => "/Users/test/Downloads",
    });

    contents.emit(
      "context-menu",
      {},
      baseParams({
        altText: "preview.png",
        hasImageContents: true,
        linkURL: "https://example.com/page",
        mediaType: "image",
        srcURL: "blob:http://127.0.0.1:3000/img-1",
        x: 42,
        y: 84,
      }),
    );

    expect(popupMenu).toHaveBeenCalledOnce();
    const [template, win] = popupMenu.mock.calls[0]!;
    expect(win).toBe(fakeWindow);
    template[0].click();
    expect(contents.copyImageAt).toHaveBeenCalledWith(42, 84);
    template[1].click();
    expect(contents.downloadURL).toHaveBeenCalledWith(
      "blob:http://127.0.0.1:3000/img-1",
    );
    template[3].click();
    expect(writeClipboardText).toHaveBeenCalledWith("https://example.com/page");
  });
});
