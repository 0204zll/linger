import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

/** Keep timestamp-based CPython caches valid when extracting the kit changes source mtimes. */
export async function preserveKitBytecode(cache: string): Promise<void> {
  if (path.basename(path.dirname(cache)) !== "__pycache__") return;
  const match = /^(.+)\.cpython-\d+(?:\.opt-\d+)?\.pyc$/.exec(
    path.basename(cache),
  );
  if (!match) return;
  const source = path.join(path.dirname(path.dirname(cache)), `${match[1]}.py`);
  const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info?.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.())
    return;

  // An isolated (-I) child ignores PYTHONDONTWRITEBYTECODE. CPython will
  // replace signed .pyc bytes unless the source matches its PEP 552 header.
  const header = Buffer.alloc(16);
  const file = await open(cache, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if ((await file.read(header)).bytesRead !== header.length) return;
  } finally {
    await file.close();
  }
  if (header.readUInt32LE(4) !== 0 || header.readUInt32LE(12) !== info.size)
    return;
  const mtime = header.readUInt32LE(8);
  if (Math.floor(info.mtimeMs / 1000) === mtime) return;
  const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await handle.utimes(info.atime, mtime);
  } finally {
    await handle.close();
  }
}
