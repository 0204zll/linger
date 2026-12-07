import { describe, expect, it, vi } from "vitest";

import { readDroppedUploadSources } from "./library-upload-queue";

describe("readDroppedUploadSources", () => {
  it("keeps files without filesystem entries alongside directory entries", async () => {
    const nested = new File(["nested"], "nested.txt");
    const virtual = new File(["virtual"], "virtual.txt");
    const hidden = new File(["hidden"], ".hidden");
    let reading = false;
    const directory = {
      isDirectory: true,
      isFile: false,
      name: "folder",
      createReader: () => ({
        readEntries(resolve: (entries: unknown[]) => void) {
          resolve(
            reading
              ? []
              : [
                  {
                    isDirectory: false,
                    isFile: true,
                    name: nested.name,
                    file: (resolveFile: (file: File) => void) =>
                      resolveFile(nested),
                  },
                ],
          );
          reading = true;
        },
      }),
    };
    const getVirtual = vi.fn(() => virtual as File | null);
    const directoryStub = vi.fn(() => new File([], "folder"));
    const transfer = {
      files: [new File([], "folder"), virtual, hidden],
      items: [
        {
          kind: "file",
          webkitGetAsEntry: () => directory,
          getAsFile: directoryStub,
        },
        { kind: "file", webkitGetAsEntry: () => null, getAsFile: getVirtual },
        { kind: "file", getAsFile: () => hidden },
      ],
    } as unknown as DataTransfer;

    const pending = readDroppedUploadSources(transfer);
    // The browser's protected data store becomes unreadable after drop dispatch.
    getVirtual.mockReturnValue(null);
    const batch = await pending;

    expect(directoryStub).not.toHaveBeenCalled();
    expect(batch.folderPaths).toEqual([["folder"]]);
    expect(batch.sources).toHaveLength(2);
    expect(getVirtual).toHaveBeenCalledOnce();
    expect(batch.sources).toEqual(
      expect.arrayContaining([
        { file: virtual, folderPath: [] },
        { file: nested, folderPath: ["folder"] },
      ]),
    );
    expect(batch.readFailures).toEqual([]);
  });

  it("does not duplicate files supplied through filesystem entries", async () => {
    const file = new File(["content"], "ordinary.txt");
    const getAsFile = vi.fn(() => file);
    const batch = await readDroppedUploadSources({
      files: [file],
      items: [
        {
          kind: "file",
          getAsFile,
          webkitGetAsEntry: () => ({
            isFile: true,
            isDirectory: false,
            name: file.name,
            file: (resolve: (file: File) => void) => resolve(file),
          }),
        },
      ],
    } as unknown as DataTransfer);

    expect(batch.sources).toEqual([{ file, folderPath: [] }]);
    expect(getAsFile).not.toHaveBeenCalled();
  });

  it("keeps the FileList fallback for browsers without item access", async () => {
    const file = new File(["content"], "ordinary.txt");
    const batch = await readDroppedUploadSources({
      files: [file, new File(["metadata"], ".hidden")],
    } as unknown as DataTransfer);

    expect(batch.sources).toEqual([{ file, folderPath: [] }]);
  });
});
