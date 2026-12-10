// Stages an optional pre-built localmodels kit archive beside distribution.json
// when LINGER_BUNDLED_LOCALMODELS_KIT_DIR is set, failing closed on missing,
// linked, non-regular, or mismatched archives and removing any stale copy when
// unset so official builds never embed a kit archive.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";

export const BUNDLED_LOCALMODELS_KIT_FILENAME = "bundled-localmodels-kit.tgz";
export const BUNDLED_LOCALMODELS_RUNTIME_FILENAME =
  "bundled-localmodels-runtime.tgz";

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyStagedArchive({
  source,
  expectedBytes,
  expectedSha256,
  target,
  label,
}) {
  let info;
  try {
    info = await lstat(source);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      throw new Error(
        `LINGER_BUNDLED_LOCALMODELS_KIT_DIR is set, but ${source} does not exist`,
        { cause: error },
      );
    }
    throw error;
  }

  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file: ${source}`);
  }

  if (info.size !== expectedBytes) {
    throw new Error(
      `${source} size mismatch for ${target}: expected ${expectedBytes} bytes, got ${info.size}`,
    );
  }

  const actualSha256 = await sha256File(source);
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `${source} sha256 mismatch for ${target}: expected ${expectedSha256}, got ${actualSha256}`,
    );
  }
  return { bytes: info.size, sha256: actualSha256 };
}

export async function stageBundledLocalmodelsKit({
  kitDir,
  distribution,
  installerDir,
}) {
  const destination = path.join(installerDir, BUNDLED_LOCALMODELS_KIT_FILENAME);
  const runtimeDestination = path.join(
    installerDir,
    BUNDLED_LOCALMODELS_RUNTIME_FILENAME,
  );
  await rm(destination, { force: true });
  await rm(runtimeDestination, { force: true });

  const resolvedKitDir = kitDir?.trim();
  if (!resolvedKitDir) return null;

  const tool = distribution?.localmodelsTool;
  if (
    !distribution ||
    typeof distribution.platform !== "string" ||
    typeof distribution.arch !== "string" ||
    !tool ||
    typeof tool.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(tool.sha256) ||
    !Number.isSafeInteger(tool.bytes) ||
    tool.bytes <= 0
  ) {
    throw new Error(
      "LINGER_BUNDLED_LOCALMODELS_KIT_DIR requires a resolved distribution.json with localmodelsTool sha256 and bytes",
    );
  }

  const target = `${distribution.platform}-${distribution.arch}`;
  const source = path.join(resolvedKitDir, `${target}.tgz`);
  const verifiedKit = await verifyStagedArchive({
    source,
    expectedBytes: tool.bytes,
    expectedSha256: tool.sha256,
    target,
    label: "Bundled localmodels kit",
  });

  let stagedRuntime;
  if (tool.pythonRuntime !== undefined) {
    const rt = tool.pythonRuntime;
    if (
      !rt ||
      typeof rt !== "object" ||
      typeof rt.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(rt.sha256) ||
      !Number.isSafeInteger(rt.bytes) ||
      rt.bytes <= 0
    ) {
      throw new Error(
        "LINGER_BUNDLED_LOCALMODELS_KIT_DIR requires valid localmodelsTool.pythonRuntime sha256 and bytes",
      );
    }
    const runtimeSource = path.join(
      resolvedKitDir,
      "runtimes",
      `${target}.tgz`,
    );
    const verifiedRuntime = await verifyStagedArchive({
      source: runtimeSource,
      expectedBytes: rt.bytes,
      expectedSha256: rt.sha256,
      target,
      label: "Bundled localmodels Python runtime",
    });
    stagedRuntime = {
      source: runtimeSource,
      destination: runtimeDestination,
      target,
      bytes: verifiedRuntime.bytes,
      sha256: verifiedRuntime.sha256,
    };
  }

  await mkdir(installerDir, { recursive: true });
  await copyFile(source, destination);
  if (stagedRuntime) {
    await copyFile(stagedRuntime.source, stagedRuntime.destination);
  }
  return {
    source,
    destination,
    target,
    bytes: verifiedKit.bytes,
    sha256: verifiedKit.sha256,
    ...(stagedRuntime ? { pythonRuntime: stagedRuntime } : {}),
  };
}
