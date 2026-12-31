import assert from "node:assert/strict";
import test from "node:test";
import { DaemonHelloRejectedError } from "@getpaseo/client/internal/daemon-client";
import { isDaemonAuthFailure, type DaemonConnection } from "../bin/client";
import { run, validateSyncStatus } from "../bin/run";
import type { DaemonTarget } from "../bin/target";

const TARGET: DaemonTarget = { connection: "tcp://127.0.0.1:6767", source: "pid-listen" };

interface Calls {
  config: number;
  invoke: Array<[string, unknown]>;
  close: number;
  readConfigError?: Error;
  invokeResult?: unknown;
}

function harness(overrides: Partial<Calls> = {}) {
  const calls: Calls = { config: 0, invoke: [], close: 0, ...overrides };
  const connection: DaemonConnection = {
    readConfig: async () => {
      calls.config += 1;
      if (calls.readConfigError) throw calls.readConfigError;
      return { agentProfiles: [{ id: "opencode-go-heavy" }] };
    },
    invoke: async (method, input) => {
      calls.invoke.push([method, input]);
      if (calls.invokeResult !== undefined) return calls.invokeResult;
      return {};
    },
    close: async () => {
      calls.close += 1;
    },
  };
  const logs: string[] = [];
  const errors: string[] = [];
  const deps = {
    resolveTarget: async () => TARGET,
    connect: async () => connection,
    log: (line: string) => logs.push(line),
    error: (line: string) => errors.push(line),
  };
  return { calls, logs, errors, deps };
}

function validStatus(overrides: Record<string, unknown> = {}) {
  return {
    armed: true,
    running: false,
    scheduleEnabled: true,
    nextRunAt: null,
    lastRun: {
      at: "2026-12-21T12:00:00.000Z",
      trigger: "manual",
      outcome: "unchanged",
      message: "All four profiles already match the payload",
      tiers: {
        heavy: "opencode-go/muse-ember-1.1",
        balanced: "opencode-go/hy4-flash",
        light: "opencode-go/subq-savant-1.4-free",
        free: "opencode-go/subq-savant-1.4-free",
      },
    },
    ...overrides,
  };
}

test("--check connects and reads daemon config only; no plugin RPC or writes", async () => {
  const h = harness();
  const code = await run(["--check"], "/paseo-home", h.deps);
  assert.equal(code, 0);
  assert.equal(h.calls.config, 1);
  assert.deepEqual(h.calls.invoke, []);
  assert.equal(h.calls.close, 1);
  assert.match(h.logs[0], /config read \(no plugin RPC, no writes\)/);
  assert.match(h.logs[0], /1 agent profiles present/);
  assert.deepEqual(h.errors, []);
});

test("--check reports a failed config read and still closes the connection", async () => {
  const h = harness({ readConfigError: new Error("daemon went away") });
  const code = await run(["--check"], "/paseo-home", h.deps);
  assert.equal(code, 1);
  assert.equal(h.calls.config, 1);
  assert.deepEqual(h.calls.invoke, []);
  assert.equal(h.calls.close, 1);
  assert.match(h.errors[0], /daemon went away/);
});

test("an unknown argument fails before connecting", async () => {
  const h = harness();
  const code = await run(["--bogus"], "/paseo-home", h.deps);
  assert.equal(code, 2);
  assert.equal(h.calls.config, 0);
  assert.deepEqual(h.calls.invoke, []);
});

test("a normal run invokes profiles.sync-now and verifies armed, outcome, and tiers", async () => {
  const h = harness({ invokeResult: validStatus() });
  const code = await run([], "/paseo-home", h.deps);
  assert.equal(code, 0);
  assert.deepEqual(h.calls.invoke, [["profiles.sync-now", {}]]);
  assert.equal(h.calls.config, 0);
  assert.equal(h.calls.close, 1);
  assert.match(h.logs.join("\n"), /OGMO sync unchanged/);
  assert.match(h.logs.join("\n"), /heavy=opencode-go\/muse-ember-1\.1/);
});

test("a failed sync outcome exits non-zero", async () => {
  const status = validStatus();
  status.lastRun.outcome = "failed";
  status.lastRun.message = "network down";
  const h = harness({ invokeResult: status });
  const code = await run([], "/paseo-home", h.deps);
  assert.equal(code, 1);
  assert.equal(h.calls.close, 1);
  assert.match(h.errors[0], /network down/);
});

test("an unarmed scheduler exits non-zero", async () => {
  const h = harness({ invokeResult: validStatus({ armed: false }) });
  assert.equal(await run([], "/paseo-home", h.deps), 1);
  assert.match(h.errors[0], /not armed/);
});

test("a missing tier exits non-zero", async () => {
  const status = validStatus();
  Reflect.deleteProperty(status.lastRun.tiers, "free");
  const h = harness({ invokeResult: status });
  assert.equal(await run([], "/paseo-home", h.deps), 1);
  assert.match(h.errors[0], /no model for tier free/);
});

test("0.23 hello rejections that need credentials count as auth failures", () => {
  for (const reason of [
    "password_required",
    "incorrect_password",
    "auth_required",
    "invalid_credential",
    "credential_revoked",
    "invalid_invite",
    "invite_expired",
    "invite_used",
    "account_revoked",
  ]) {
    const error = new DaemonHelloRejectedError({ reason, accepts: [] });
    assert.equal(isDaemonAuthFailure(error), true, reason);
  }
  assert.equal(isDaemonAuthFailure(new Error("connect ECONNREFUSED")), false);
  assert.equal(
    isDaemonAuthFailure(
      new DaemonHelloRejectedError({ reason: "incompatible_protocol", accepts: [] }),
    ),
    false,
  );
});

test("auth classification falls back to reason/message without the client class", () => {
  // A plain error carrying only a rejection reason (e.g. another realm's copy
  // of the client): auth reasons count, a non-auth reason must not fall
  // through to message matching.
  const byReason = (reason: string, message: string) =>
    Object.assign(new Error(message), { reason });
  assert.equal(isDaemonAuthFailure(byReason("credential_revoked", "whatever")), true);
  assert.equal(isDaemonAuthFailure(byReason("auth_required", "whatever")), true);
  assert.equal(
    isDaemonAuthFailure(byReason("incompatible_protocol", "Password required")),
    false,
  );
  // Message-only fallback, including credential_revoked's upstream wording.
  assert.equal(isDaemonAuthFailure(new Error("Device access revoked")), true);
  assert.equal(isDaemonAuthFailure(new Error("Credential revoked")), true);
  assert.equal(isDaemonAuthFailure(new Error("Invite expired")), true);
  assert.equal(isDaemonAuthFailure(new Error("Authentication required")), true);
  assert.equal(isDaemonAuthFailure(new Error("the daemon was invited to restart")), false);
});

test("validateSyncStatus accepts a valid status", () => {
  const result = validateSyncStatus(validStatus());
  assert.equal(result.outcome, "unchanged");
  assert.equal(result.tiers.heavy, "opencode-go/muse-ember-1.1");
});

test("a null free tier succeeds and prints (none)", async () => {
  const status = validStatus();
  (status.lastRun.tiers as Record<string, string | null>).free = null;
  const h = harness({ invokeResult: status });
  const code = await run([], "/paseo-home", h.deps);
  assert.equal(code, 0);
  assert.match(h.logs.join("\n"), /free=\(none\)/);
  assert.deepEqual(h.errors, []);
});

test("an empty string tier still exits non-zero", async () => {
  const status = validStatus();
  status.lastRun.tiers.free = "";
  const h = harness({ invokeResult: status });
  assert.equal(await run([], "/paseo-home", h.deps), 1);
  assert.match(h.errors[0], /no model for tier free/);
});
