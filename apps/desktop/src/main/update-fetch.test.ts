import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateFetch } from "./update-fetch.js";

const servers: http.Server[] = [];

const serve = async (handler: http.RequestListener): Promise<string> => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

// Like the updater's download: a sink slower than the network, so the body
// is paused by backpressure when the server closes the connection.
const slowRead = async (response: Response): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  await pipeline(
    Readable.fromWeb(response.body as never),
    new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        setTimeout(callback, 1);
      },
    }),
  );
  return Buffer.concat(chunks);
};

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("updateFetch must not use the global fetch");
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("updateFetch", () => {
  it("reads a whole body the server closes right after sending while the reader lags", async () => {
    // The undici in Electron's Node threw an uncaught assert(!this.paused)
    // here, from the socket's 'end' event.
    for (const size of [200_000, 1_000_000]) {
      const body = randomBytes(size);
      const url = await serve((_request, response) => {
        response.writeHead(200, {
          "content-length": size,
          connection: "close",
        });
        response.end(body);
      });
      for (let i = 0; i < 3; i++) {
        const response = await updateFetch(new URL(`${url}/package`));
        expect(response.status).toBe(200);
        expect((await slowRead(response)).equals(body)).toBe(true);
      }
    }
  });

  it("follows redirects to another host, as GitHub sends release files", async () => {
    const assets = await serve((request, response) => {
      if (request.url === "/asset") {
        response.writeHead(302, { location: "/signed/asset" });
        response.end();
        return;
      }
      response.end(`served ${request.url}`);
    });
    const releases = await serve((_request, response) => {
      response.writeHead(302, { location: `${assets}/asset` });
      response.end("redirecting");
    });
    const response = await updateFetch(new URL(`${releases}/download/x`));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("served /signed/asset");
  });

  it("fails the body, not the process, when the connection drops mid-body", async () => {
    const url = await serve((_request, response) => {
      response.writeHead(200, {
        "content-length": 1_000_000,
        connection: "close",
      });
      response.write(randomBytes(100_000), () => response.socket?.destroy());
    });
    const response = await updateFetch(new URL(`${url}/package`));
    await expect(slowRead(response)).rejects.toThrow();
  });

  it("returns other statuses without a body", async () => {
    const url = await serve((_request, response) => {
      response.writeHead(404);
      response.end("missing");
    });
    const response = await updateFetch(new URL(`${url}/manifest.json`));
    expect(response.status).toBe(404);
    expect(response.ok).toBe(false);
    expect(response.body).toBeNull();
  });

  it("gives up on a redirect loop", async () => {
    const url = await serve((_request, response) => {
      response.writeHead(302, { location: "/again" });
      response.end();
    });
    await expect(updateFetch(new URL(`${url}/package`))).rejects.toThrow(
      "/package redirected too many times",
    );
  });

  it("refuses protocols other than http and https", async () => {
    await expect(updateFetch(new URL("file:///etc/hosts"))).rejects.toThrow(
      "Unsupported protocol file:",
    );
  });

  it("forwards Range and If-Range headers across redirects and preserves 206 response headers", async () => {
    const body = Buffer.from("0123456789abcdef");
    let seenRange: string | undefined;
    let seenIfRange: string | undefined;
    const storage = await serve((request, response) => {
      seenRange = request.headers.range;
      const ifRange = request.headers["if-range"];
      seenIfRange = Array.isArray(ifRange) ? ifRange[0] : ifRange;
      const slice = body.subarray(6);
      response.writeHead(206, {
        "content-length": slice.length,
        "content-range": `bytes 6-${body.length - 1}/${body.length}`,
        etag: '"etag-v1"',
      });
      response.end(slice);
    });
    const releases = await serve((_request, response) => {
      response.writeHead(302, { location: `${storage}/pkg.tar.gz` });
      response.end();
    });

    const response = await updateFetch(new URL(`${releases}/download/pkg`), {
      headers: { range: "bytes=6-", "if-range": '"etag-v1"' },
    });
    expect(seenRange).toBe("bytes=6-");
    expect(seenIfRange).toBe('"etag-v1"');
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 6-15/16");
    expect(response.headers.get("etag")).toBe('"etag-v1"');
    expect(Buffer.from(await response.arrayBuffer()).toString("utf8")).toBe(
      "6789abcdef",
    );
  });

  it("aborts in-flight header waits and body streams when AbortSignal fires", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      updateFetch(new URL("http://127.0.0.1:1/never"), {
        signal: preAborted.signal,
      }),
    ).rejects.toThrow();

    let headerRequestClosed = false;
    let markRequestReceived!: () => void;
    const requestReceived = new Promise<void>((resolve) => {
      markRequestReceived = resolve;
    });
    const headerUrl = await serve((request) => {
      request.once("close", () => {
        headerRequestClosed = true;
      });
      markRequestReceived();
    });
    const headerAbort = new AbortController();
    const pendingHeaders = updateFetch(new URL(`${headerUrl}/hang`), {
      signal: headerAbort.signal,
    });
    await requestReceived;
    headerAbort.abort();
    await expect(pendingHeaders).rejects.toThrow();
    await vi.waitFor(() => expect(headerRequestClosed).toBe(true));

    let markBodyStarted!: () => void;
    const bodyStarted = new Promise<void>((resolve) => {
      markBodyStarted = resolve;
    });
    const bodyUrl = await serve((_request, response) => {
      response.writeHead(200, { "content-length": 1_000_000 });
      response.write(Buffer.alloc(1024, 1), () => markBodyStarted());
    });
    const bodyAbort = new AbortController();
    const response = await updateFetch(new URL(`${bodyUrl}/stream`), {
      signal: bodyAbort.signal,
    });
    await bodyStarted;
    const reading = slowRead(response);
    bodyAbort.abort();
    await expect(reading).rejects.toThrow();
  });
});
