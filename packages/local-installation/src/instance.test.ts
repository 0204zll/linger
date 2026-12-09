import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { parseEnv } from "node:util";
import { afterEach, expect, it } from "vitest";
import { prepareLiveKitSettings } from "./native-livekit.js";
import { expectPrivate } from "./test-support/private.js";
import {
  type Instance,
  atomicPrivate,
  initializeInstance,
  loadInstance,
  readLocalIdentityKey,
  withInstanceLock,
  writeModelConfig,
} from "./instance.js";
const homes: string[] = [];
async function home() {
  const value = await mkdtemp(path.join(tmpdir(), "linger-instance-"));
  homes.push(value);
  return value;
}
afterEach(async () => {
  await Promise.all(
    homes.splice(0).map((value) => rm(value, { recursive: true, force: true })),
  );
});
it("persists stable private settings and credentials across repeated initialization", async () => {
  const root = await home();
  const first = await initializeInstance({ name: "default", home: root });
  const secrets = await readFile(path.join(first.root, "services.env"), "utf8");
  const second = await initializeInstance({ name: "default", home: root });
  expect(second).toEqual(first);
  expect(await loadInstance({ name: "default", home: root })).toEqual(first);
  expect(await readFile(path.join(first.root, "services.env"), "utf8")).toBe(
    secrets,
  );
  expect(first.origin).toBe(`http://localhost:${first.port}`);
  await expectPrivate(path.join(first.root, "instance.json"));
  await expectPrivate(first.root, "directory");
});
// Without the encryption key TeamHub cannot save a Composio key from the Apps
// page.
it("gives every instance its own TEAMHUB_SECRET_ENCRYPTION_KEY", async () => {
  const root = await home();
  const one = await initializeInstance({ name: "one", home: root });
  const two = await initializeInstance({ name: "two", home: root });
  const env = async (instance: Instance) =>
    parseEnv(await readFile(path.join(instance.root, "services.env"), "utf8"))
      .TEAMHUB_SECRET_ENCRYPTION_KEY;
  const first = await env(one);
  expect(Buffer.from(first!, "base64")).toHaveLength(32);
  expect(Buffer.from(first!, "base64").toString("base64")).toBe(first);
  expect(await env(two)).not.toBe(first);
});
// Instances installed before the key existed get it on their next install or start.
it("adds a missing TEAMHUB_SECRET_ENCRYPTION_KEY once and keeps every other credential", async () => {
  const name = "TEAMHUB_SECRET_ENCRYPTION_KEY";
  const root = await home();
  const instance = await initializeInstance({ name: "older", home: root });
  const file = path.join(instance.root, "services.env");
  const older = (await readFile(file, "utf8"))
    .split("\n")
    .filter((line) => !line.startsWith(`${name}=`))
    .join("\n");
  await writeFile(file, older);
  await initializeInstance({ name: "older", home: root });
  const upgraded = await readFile(file, "utf8");
  expect(upgraded.startsWith(older)).toBe(true);
  const key = parseEnv(upgraded)[name];
  expect(Buffer.from(key!, "base64")).toHaveLength(32);
  await expectPrivate(file);
  await initializeInstance({ name: "older", home: root });
  expect(await readFile(file, "utf8")).toBe(upgraded);
});
// Without the identity key the app cannot tell TeamHub from another process
// on its port. It stays out of services.env, which the services' env is
// built from.
it("gives every instance its own private identity key outside services.env", async () => {
  const root = await home();
  const one = await initializeInstance({ name: "one", home: root });
  const two = await initializeInstance({ name: "two", home: root });
  const first = await readLocalIdentityKey(one.root);
  expect(Buffer.from(first!, "base64")).toHaveLength(32);
  expect(await readLocalIdentityKey(two.root)).not.toBe(first);
  const file = path.join(one.root, "local-identity.key");
  await expectPrivate(file);
  expect(
    await readFile(path.join(one.root, "services.env"), "utf8"),
  ).not.toContain("TEAMHUB_LOCAL_IDENTITY_KEY");
  await initializeInstance({ name: "one", home: root });
  expect(await readLocalIdentityKey(one.root)).toBe(first);
});
it("rejects path traversal names and invalid ports", async () => {
  const root = await home();
  await expect(
    initializeInstance({ name: "../evil", home: root }),
  ).rejects.toThrow(/name/i);
  await expect(
    initializeInstance({ name: "ok", home: root, port: 70000 }),
  ).rejects.toThrow(/port/i);
});
it("rejects an explicitly occupied port without killing its owner", async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  try {
    await expect(
      initializeInstance({
        name: "busy",
        home: await home(),
        port: address.port,
      }),
    ).rejects.toThrow(/port/i);
  } finally {
    server.close();
  }
});
it("serializes concurrent initialization and refuses active operation locks", async () => {
  const root = await home();
  const [one, two] = await Promise.all([
    initializeInstance({ name: "shared", home: root }),
    initializeInstance({ name: "shared", home: root }),
  ]);
  expect(one).toEqual(two);
  await withInstanceLock(one, async () => {
    await expect(withInstanceLock(two, async () => {})).rejects.toThrow(
      /busy/i,
    );
  });
  await expect(withInstanceLock(one, async () => 42)).resolves.toBe(42);
});
it("keeps gateway keys in a separate private file and validates provider URLs", async () => {
  const instance = await initializeInstance({
    name: "model",
    home: await home(),
  });
  await writeModelConfig(instance, {
    baseUrl: "https://models.example.test/v1",
    apiKey: "super-private-key",
    model: "local-chat-model",
  });
  const descriptor = await readFile(
    path.join(instance.root, "instance.json"),
    "utf8",
  );
  expect(descriptor).not.toContain("super-private-key");
  const saved = await loadInstance({
    name: "model",
    home: path.dirname(path.dirname(instance.root)),
  });
  expect(saved?.model?.baseUrl).toBe("https://models.example.test/v1");
  expect(await readFile(instance.model!.keyFile, "utf8")).toBe(
    "super-private-key",
  );
  await expectPrivate(instance.model!.keyFile);
  await expect(
    writeModelConfig(instance, {
      baseUrl: "https://user:secret@models.test",
      apiKey: "secret",
      model: "local-chat-model",
    }),
  ).rejects.toThrow(/URL/i);
});
it("assigns distinct stable ports to two concurrent instances", async () => {
  const root = await home();
  const [one, two] = await Promise.all([
    initializeInstance({ name: "first", home: root }),
    initializeInstance({ name: "second", home: root }),
  ]);
  expect(one.port).not.toBe(two.port);
});
it("does not assign another stopped instance explicit port", async () => {
  const root = await home();
  const first = await initializeInstance({ name: "first", home: root });
  await expect(
    initializeInstance({ name: "second", home: root, port: first.port }),
  ).rejects.toThrow(/port/i);
});
it.each(["httpPort", "rtcPort"] as const)(
  "keeps a stopped instance's LiveKit %s reserved when creating another instance",
  async (key) => {
    const root = await home();
    const first = await initializeInstance({ name: "first", home: root });
    const settings = await prepareLiveKitSettings(
      first.root,
      new Set([first.port]),
    );
    const settingsFile = path.join(first.root, "livekit.env");
    const saved = await readFile(settingsFile, "utf8");
    await expect(
      initializeInstance({ name: "second", home: root, port: settings[key] }),
    ).rejects.toThrow("Port is reserved by another instance");
    expect(await loadInstance({ name: "second", home: root })).toBeUndefined();
    expect(await readFile(settingsFile, "utf8")).toBe(saved);
  },
);
it("isolates the Compose project when two homes use the same instance name", async () => {
  const firstHome = await mkdtemp(path.join(tmpdir(), "linger-first-"));
  const secondHome = await mkdtemp(path.join(tmpdir(), "linger-second-"));
  homes.push(firstHome, secondHome);
  const first = await initializeInstance({ name: "default", home: firstHome });
  const second = await initializeInstance({
    name: "default",
    home: secondHome,
  });
  expect(first.project).not.toBe(second.project);
  expect(
    (await initializeInstance({ name: "default", home: firstHome })).project,
  ).toBe(first.project);
});
it("persists the initial Computer display name across retries", async () => {
  const root = await home();
  const first = await initializeInstance({
    name: "computer-name",
    home: root,
    computerName: "My work computer",
  });
  expect(first.computerName).toBe("My work computer");
  const second = await initializeInstance({
    name: "computer-name",
    home: root,
    computerName: "Retry keeps the name",
  });
  expect(second.computerName).toBe("My work computer");
});
it("persists and reloads private instance state under a non-ASCII home path with spaces", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "linger-instance-caf\u00e9 \u30c6\u30b9\u30c8-"),
  );
  homes.push(root);
  const created = await initializeInstance({ name: "default", home: root });
  expect(await loadInstance({ name: "default", home: root })).toEqual(created);
  await expectPrivate(created.root, "directory");
  await expectPrivate(path.join(created.root, "instance.json"));
  await expectPrivate(path.join(created.root, "services.env"));
  await expectPrivate(path.join(created.root, "local-identity.key"));
  const secrets = parseEnv(
    await readFile(path.join(created.root, "services.env"), "utf8"),
  );
  expect(secrets.LINGER_POSTGRES_PASSWORD).toMatch(/^[a-f0-9]{64}$/);
  expect(secrets.LINGER_SECRET_SEED).toMatch(/^[a-f0-9]{64}$/);
  expect(
    Buffer.from(secrets.TEAMHUB_SECRET_ENCRYPTION_KEY!, "base64"),
  ).toHaveLength(32);
  const identityKey = await readLocalIdentityKey(created.root);
  expect(Buffer.from(identityKey!, "base64")).toHaveLength(32);
});
it("rejects truncated instance.json cleanly without deleting or overwriting the file on disk", async () => {
  const root = await home();
  const instance = await initializeInstance({ name: "damaged", home: root });
  const file = path.join(instance.root, "instance.json");
  const truncated = '{"name":';
  await atomicPrivate(file, truncated);
  await expect(loadInstance({ name: "damaged", home: root })).rejects.toThrow(
    SyntaxError,
  );
  expect(await readFile(file, "utf8")).toBe(truncated);
});

it("counts a Computer name in code points, the unit its contract states", async () => {
  const root = await home();
  // contracts/openapi/linger-installer/openapi.yaml bounds the field with
  // maxLength: 120, and TeamHub counts a Computer name in the same unit, so
  // 120 astral characters (240 UTF-16 units) must be accepted.
  const emoji = "\u{1F600}".repeat(120);
  const instance = await initializeInstance({
    name: "named",
    home: root,
    computerName: emoji,
  });
  expect(instance.computerName).toBe(emoji);
  const other = await home();
  await expect(
    initializeInstance({
      name: "named",
      home: other,
      computerName: emoji + "\u{1F600}",
    }),
  ).rejects.toThrow("Invalid Computer name");
});
