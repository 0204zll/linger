export interface MonotonicDownloadInput {
  readonly bytes_per_second?: number;
  readonly done_bytes: number;
  readonly source?: string;
  readonly step: "download" | "verify";
  readonly total_bytes: number;
}

/**
 * Monotonic download progress state held across snapshots so progress bars
 * never run backwards during multi-file verification, mirror retries, or
 * lagging status refreshes.
 */
export interface SteadyModelDownload {
  readonly bytesPerSecond: number;
  readonly doneBytes: number;
  readonly percent: number;
  readonly source: string | undefined;
  readonly totalBytes: number;
  readonly verifying: boolean;
}

export function steadyModelDownload(
  previous: SteadyModelDownload | null,
  state: string,
  download: MonotonicDownloadInput | undefined,
): SteadyModelDownload | null {
  if (state !== "downloading" || !download) return null;

  const incomingDone = Math.max(0, download.done_bytes);
  const incomingTotal = Math.max(0, download.total_bytes);
  const incomingBps = Math.max(0, download.bytes_per_second ?? 0);
  const incomingSource = download.source?.trim() || undefined;
  const incomingVerify = download.step === "verify";

  const prevTotal = previous?.totalBytes ?? 0;
  const prevDone = previous
    ? prevTotal > 0
      ? Math.min(prevTotal, previous.doneBytes)
      : previous.doneBytes
    : 0;

  let totalBytes: number;
  let doneBytes: number;
  if (incomingTotal === 0 && prevTotal > 0) {
    totalBytes = prevTotal;
    doneBytes = Math.min(prevTotal, Math.max(prevDone, incomingDone));
  } else if (prevTotal === 0) {
    totalBytes = incomingTotal;
    doneBytes =
      totalBytes > 0
        ? Math.min(totalBytes, Math.max(prevDone, incomingDone))
        : Math.max(prevDone, incomingDone);
  } else if (incomingTotal === prevTotal) {
    totalBytes = incomingTotal;
    doneBytes = Math.min(totalBytes, Math.max(prevDone, incomingDone));
  } else if (incomingTotal < prevTotal) {
    // A smaller total during verification or with fewer done bytes reflects a
    // single-file or stale snapshot; preserve the job total and high-water
    // bytes.
    const clampedIncoming = Math.min(incomingDone, incomingTotal);
    if (incomingVerify || clampedIncoming < prevDone) {
      totalBytes = prevTotal;
      doneBytes = Math.min(prevTotal, Math.max(prevDone, incomingDone));
    } else {
      totalBytes = incomingTotal;
      doneBytes = clampedIncoming;
    }
  } else {
    totalBytes = incomingTotal;
    doneBytes = Math.min(totalBytes, Math.max(prevDone, incomingDone));
  }

  // Keep final verification sticky if an older kit restarts byte counts to hash
  // the finished payload while reporting step="download". Intermediate
  // multi-file verification (prevDone < prevTotal) transitions cleanly back to
  // download for subsequent files.
  const wasFinalVerify = Boolean(
    previous?.verifying && (prevTotal === 0 || prevDone >= prevTotal),
  );
  const verifying =
    incomingVerify ||
    (wasFinalVerify &&
      (incomingTotal === 0 || incomingTotal === prevTotal) &&
      incomingDone < prevDone);

  const percent =
    verifying && totalBytes === 0
      ? 100
      : totalBytes > 0
        ? Math.min(100, Math.max(0, Math.round((doneBytes / totalBytes) * 100)))
        : 0;

  const bytesPerSecond = verifying
    ? 0
    : incomingBps > 0
      ? incomingBps
      : (previous?.bytesPerSecond ?? 0);

  // Do not latch a placeholder source (such as the kit's default "huggingface")
  // before the first bytes arrive. During verification, only fall back to the
  // latched source when the incoming source is empty or default "huggingface".
  const source =
    !verifying && doneBytes === 0
      ? undefined
      : verifying
        ? !incomingSource || incomingSource === "huggingface"
          ? (previous?.source ?? incomingSource)
          : incomingSource
        : (incomingSource ?? previous?.source);

  if (
    previous &&
    previous.bytesPerSecond === bytesPerSecond &&
    previous.doneBytes === doneBytes &&
    previous.percent === percent &&
    previous.source === source &&
    previous.totalBytes === totalBytes &&
    previous.verifying === verifying
  ) {
    return previous;
  }

  return {
    bytesPerSecond,
    doneBytes,
    percent,
    source,
    totalBytes,
    verifying,
  };
}

export function applySteadyDownload<T extends MonotonicDownloadInput>(
  download: T | undefined,
  steady: SteadyModelDownload | null,
): T | undefined {
  if (!download || !steady) return download;
  const { source: _incomingSource, ...rest } = download;
  return {
    ...rest,
    bytes_per_second: steady.bytesPerSecond,
    done_bytes: steady.doneBytes,
    ...(steady.source !== undefined ? { source: steady.source } : {}),
    step: steady.verifying ? "verify" : "download",
    total_bytes: steady.totalBytes,
  } as T;
}
