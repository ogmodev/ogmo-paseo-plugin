import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import {
  DaemonTargetError,
  normalizeListen,
  resolveDaemonTarget,
  type TargetDeps,
} from "../bin/target";

const HOME = "/paseo-home";
const BOOT = "boot-1";
const NOW = Date.parse("2026-12-21T12:00:00.000Z");

function lock(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pid: 100,
    startedAt: new Date(NOW).toISOString(),
    hostname: "host",
    uid: 1000,
    listen: "0.0.0.0:6767",
    serverId: "srv_test",
    bootId: BOOT,
    ...fields,
  };
}

function worker(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pid: 101,
    supervisorPid: 100,
    serverId: "srv_test",
    ownerEndpoint: "/run/user/1000/paseo/owner.sock",
    startedAt: new Date(NOW).toISOString(),
    bootId: BOOT,
    ...fields,
  };
}

function deps(
  files: Record<string, unknown>,
  overrides: Partial<TargetDeps> = {},
): TargetDeps {
  return {
    readFile: async (filePath) => {
      if (!(filePath in files)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return JSON.stringify(files[filePath]);
    },
    now: () => NOW,
    uptimeSeconds: () => 1000,
    bootId: () => BOOT,
    isPidRunning: () => true,
    ...overrides,
  };
}

const pidPath = path.join(HOME, "paseo.pid");
const workerPath = path.join(HOME, "worker-owner-endpoint.json");

test("ownerEndpoint in paseo.pid wins and no worker record is needed", async () => {
  const target = await resolveDaemonTarget(
    HOME,
    deps({ [pidPath]: lock({ ownerEndpoint: "/run/paseo/owner.sock" }) }),
  );
  assert.deepEqual(target, { connection: "/run/paseo/owner.sock", source: "pid-owner" });
});

test("a valid worker record supplies the owner endpoint when paseo.pid lacks one", async () => {
  const target = await resolveDaemonTarget(HOME, deps({ [pidPath]: lock(), [workerPath]: worker() }));
  assert.deepEqual(target, {
    connection: "/run/user/1000/paseo/owner.sock",
    source: "worker-owner-endpoint",
  });
});

test("a stale worker record (supervisor pid mismatch) is ignored", async () => {
  const target = await resolveDaemonTarget(
    HOME,
    deps({ [pidPath]: lock(), [workerPath]: worker({ supervisorPid: 999 }) }),
  );
  assert.deepEqual(target, { connection: "tcp://127.0.0.1:6767", source: "pid-listen" });
});

test("a stale worker record (server id mismatch) is ignored", async () => {
  const target = await resolveDaemonTarget(
    HOME,
    deps({ [pidPath]: lock(), [workerPath]: worker({ serverId: "srv_other" }) }),
  );
  assert.deepEqual(target, { connection: "tcp://127.0.0.1:6767", source: "pid-listen" });
});

test("a stale worker record (dead worker pid) is ignored", async () => {
  const target = await resolveDaemonTarget(
    HOME,
    deps({ [pidPath]: lock(), [workerPath]: worker() }, { isPidRunning: () => false }),
  );
  assert.deepEqual(target, { connection: "tcp://127.0.0.1:6767", source: "pid-listen" });
});

test("a stale worker record (previous boot) is ignored", async () => {
  const target = await resolveDaemonTarget(
    HOME,
    deps({ [pidPath]: lock(), [workerPath]: worker({ bootId: "boot-0" }) }),
  );
  assert.deepEqual(target, { connection: "tcp://127.0.0.1:6767", source: "pid-listen" });
});

test("a malformed worker record is ignored", async () => {
  const target = await resolveDaemonTarget(
    HOME,
    deps({ [pidPath]: lock(), [workerPath]: { pid: "not-a-pid" } }),
  );
  assert.deepEqual(target, { connection: "tcp://127.0.0.1:6767", source: "pid-listen" });
});

test("listen target normalizes wildcard binds to loopback", () => {
  assert.equal(normalizeListen("0.0.0.0:6767"), "tcp://127.0.0.1:6767");
  assert.equal(normalizeListen("[::]:6767"), "tcp://[::1]:6767");
  assert.equal(normalizeListen("tcp://0.0.0.0:6767"), "tcp://127.0.0.1:6767");
  assert.equal(normalizeListen("127.0.0.1:1234"), "tcp://127.0.0.1:1234");
  assert.equal(normalizeListen("[::1]:1234"), "tcp://[::1]:1234");
});

test("listen target rejects malformed or out-of-range addresses", () => {
  assert.throws(() => normalizeListen("not-an-endpoint"), DaemonTargetError);
  assert.throws(() => normalizeListen("127.0.0.1:99999"), DaemonTargetError);
});

test("no target fails loudly", async () => {
  await assert.rejects(
    resolveDaemonTarget(HOME, deps({ [pidPath]: lock({ listen: null }) })),
    (error: unknown) => {
      assert.ok(error instanceof DaemonTargetError);
      assert.match(error.message, /neither ownerEndpoint nor listen/);
      return true;
    },
  );
});

test("a missing or invalid pid file fails loudly", async () => {
  await assert.rejects(resolveDaemonTarget(HOME, deps({})), DaemonTargetError);
  await assert.rejects(resolveDaemonTarget(HOME, deps({ [pidPath]: { pid: 0 } })), DaemonTargetError);
});
