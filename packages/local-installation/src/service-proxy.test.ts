import { expect, it } from "vitest";

import {
  childProcessProxyEnv,
  httpProxyUrl,
  mergeCaseInsensitiveEnv,
  noProxyValue,
  normalizeNoProxy,
  parseProxyUrl,
  systemProxyEnvironment,
} from "./service-proxy.js";

it("parses well-formed single-line proxy URLs across schemes and rejects malformed ones", () => {
  expect(parseProxyUrl(" socks5h://127.0.0.1:7891 ")?.protocol).toBe(
    "socks5h:",
  );
  expect(parseProxyUrl("http://[::1]:7890/")?.host).toBe("[::1]:7890");
  expect(parseProxyUrl("http://127.0.0.1:7890?a=1")).toBeUndefined();
  expect(parseProxyUrl("http://127.0.0.1:7890#frag")).toBeUndefined();
  expect(parseProxyUrl("http://127.0.0.1:7890/path")).toBeUndefined();
  expect(parseProxyUrl("http://127.0.0.1:7890\r\n")).toBeUndefined();
});

it("validates HTTP and HTTPS proxy URLs and rejects non-HTTP or malformed ones", () => {
  expect(httpProxyUrl(" http://127.0.0.1:7890 ")).toBe("http://127.0.0.1:7890");
  expect(httpProxyUrl("https://proxy.corp:8443")).toBe(
    "https://proxy.corp:8443",
  );
  expect(httpProxyUrl("http://user:pass@proxy.corp:8080")).toBe(
    "http://user:pass@proxy.corp:8080",
  );
  expect(httpProxyUrl("http://[::1]:7890")).toBe("http://[::1]:7890");
  expect(httpProxyUrl("http://127.0.0.1:7890/")).toBe("http://127.0.0.1:7890/");
  expect(httpProxyUrl("socks5://127.0.0.1:7891")).toBeUndefined();
  expect(httpProxyUrl("socks5h://127.0.0.1:7891")).toBeUndefined();
  expect(httpProxyUrl("socks4://127.0.0.1:1080")).toBeUndefined();
  expect(httpProxyUrl("127.0.0.1:7890")).toBeUndefined();
  expect(httpProxyUrl("http://")).toBeUndefined();
  expect(httpProxyUrl("http://127.0.0.1:7890/path")).toBeUndefined();
  expect(httpProxyUrl("http://127.0.0.1:7890\nX=1")).toBeUndefined();
  expect(httpProxyUrl("")).toBeUndefined();
  expect(httpProxyUrl(undefined)).toBeUndefined();
});

it("normalizes NO_PROXY entries and drops empty or control-char values", () => {
  expect(
    normalizeNoProxy(" corp.example , .internal, corp.example, bad\nentry "),
  ).toBe("corp.example,.internal");
  expect(normalizeNoProxy(" , ")).toBeUndefined();
  expect(normalizeNoProxy(undefined)).toBeUndefined();
});

it("adds the system proxy with loopback in NO_PROXY", () => {
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: " http://127.0.0.1:7890 ",
    }),
  ).toEqual({
    HTTPS_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: "localhost,127.0.0.1,::1",
  });
});

it("keeps the person's NO_PROXY entries under the name they used", () => {
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: "http://p:1",
      no_proxy: "corp.example, localhost",
    }),
  ).toEqual({
    HTTPS_PROXY: "http://p:1",
    no_proxy: "corp.example,localhost,127.0.0.1,::1",
  });
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: "http://p:1",
      NO_PROXY: "a.example",
      no_proxy: "b.example",
    }),
  ).toEqual({
    HTTPS_PROXY: "http://p:1",
    NO_PROXY: "a.example,localhost,127.0.0.1,::1",
  });
});

it("merges LINGER_SYSTEM_NO_PROXY with existing NO_PROXY and loopback without duplicates", () => {
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
      LINGER_SYSTEM_NO_PROXY: "corp.example, .internal, localhost",
    }),
  ).toEqual({
    HTTPS_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: "corp.example,.internal,localhost,127.0.0.1,::1",
  });
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
      no_proxy: "a.example",
      LINGER_SYSTEM_NO_PROXY: "b.example, a.example, 127.0.0.1",
    }),
  ).toEqual({
    HTTPS_PROXY: "http://127.0.0.1:7890",
    no_proxy: "a.example,b.example,127.0.0.1,localhost,::1",
  });
});

it("adds nothing for invalid/non-HTTP system proxies or when the person set HTTPS_PROXY", () => {
  expect(systemProxyEnvironment({})).toEqual({});
  expect(systemProxyEnvironment({ LINGER_SYSTEM_HTTPS_PROXY: " " })).toEqual(
    {},
  );
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: "socks5://127.0.0.1:7891",
      LINGER_SYSTEM_NO_PROXY: "corp.example",
    }),
  ).toEqual({});
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: "not-a-url",
    }),
  ).toEqual({});
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: "http://system:1",
      HTTPS_PROXY: "http://mine:2",
    }),
  ).toEqual({});
  expect(
    systemProxyEnvironment({
      LINGER_SYSTEM_HTTPS_PROXY: "http://system:1",
      https_proxy: "http://mine:2",
    }),
  ).toEqual({});
});

it("reads mixed-case NO_PROXY, builds child-process proxy env with extra hosts, and merges case-insensitively", () => {
  const mapped = childProcessProxyEnv(
    {
      LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
      No_Proxy: "corp.example",
    },
    ["192.168.1.2", "corp.example"],
  );
  expect(mapped).toEqual({
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    No_Proxy: "corp.example,localhost,127.0.0.1,::1,192.168.1.2",
  });
  expect(noProxyValue(mapped)).toBe(
    "corp.example,localhost,127.0.0.1,::1,192.168.1.2",
  );
  expect(
    mergeCaseInsensitiveEnv(
      { PATH: "/bin", No_Proxy: "old", Http_Proxy: "" },
      mapped,
    ),
  ).toEqual({
    PATH: "/bin",
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    No_Proxy: "corp.example,localhost,127.0.0.1,::1,192.168.1.2",
  });
});
