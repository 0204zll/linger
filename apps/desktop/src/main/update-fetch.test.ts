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
});
