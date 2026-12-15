import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ProfileSyncScheduler,
  type DaemonConfigClient,
  type ProviderModels,
  type SettingsRead,
} from "../server/scheduler";
import { DEFAULT_PAYLOAD_URL, type RunResult, type SyncSettings } from "../shared/contract";
import { MANAGED_PROFILES, OPENCODE_PROVIDER } from "../shared/profiles";
import type { AgentProfileLike } from "../server/reconcile";
import { cloneUnknown, fixtureTiers, loadFixture } from "./fixture";

const FIXTURE: unknown = loadFixture();
const FIXED_NOW_MS = Date.parse("2026-12-14T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(() => resolve(undefined));
    });
  }
}

function makeSettings(overrides: Partial<SyncSettings> = {}): SyncSettings {
  const base: SyncSettings = {
    scheduleEnabled: true,
    plan: "go",
    workload: "general",
    intervalHours: 4,
    payloadUrl: DEFAULT_PAYLOAD_URL,
  };
  return { ...base, ...overrides };
}

interface TimerHandle {
  id: number;
  callback: () => void;
  delay: number;
  cleared: boolean;
}

class FakeTimers {
  readonly handles: TimerHandle[] = [];
  readonly cleared: TimerHandle[] = [];
  private nextId = 1;

  readonly setTimer = (callback: () => void, delay: number): TimerHandle => {
    const handle: TimerHandle = { id: this.nextId, callback, delay, cleared: false };
    this.nextId++;
    this.handles.push(handle);
    return handle;
  };

  readonly clearTimer = (handle: unknown): void => {
    const timer = handle as TimerHandle;
    timer.cleared = true;
    this.cleared.push(timer);
  };

  get lastDelay(): number | null {
    const handle = this.handles[this.handles.length - 1];
    return handle ? handle.delay : null;
  }

  get activeCount(): number {
    return this.handles.filter((handle) => !handle.cleared).length;
  }

  lastHandle(): TimerHandle | null {
    return this.handles[this.handles.length - 1] ?? null;
  }
}

class FakeDaemon implements DaemonConfigClient {
  profiles: AgentProfileLike[];
  getCalls = 0;
  patchCalls = 0;
  lastPatchProfiles: AgentProfileLike[] | null = null;
  tamper: ((profiles: AgentProfileLike[]) => AgentProfileLike[]) | null = null;
  listModelsCalls = 0;
  models: () => Promise<ProviderModels> = async () => ({ models: [] });
  readonly config: DaemonConfigClient["config"];
  readonly providers: DaemonConfigClient["providers"] = {
    listModels: async () => {
      this.listModelsCalls++;
      return this.models();
    },
  };

  constructor(initial: readonly AgentProfileLike[] = []) {
    this.profiles = [...initial];
    this.config = {
      get: async () => {
        this.getCalls++;
        return { config: { agentProfiles: this.profiles } };
      },
      patch: async (patch: { agentProfiles: AgentProfileLike[] }) => {
        this.patchCalls++;
        this.lastPatchProfiles = patch.agentProfiles;
        const stored = this.tamper ? this.tamper(patch.agentProfiles) : patch.agentProfiles;
        this.profiles = stored;
        return { config: { agentProfiles: stored } };
      },
    };
  }
}

interface Harness {
  scheduler: ProfileSyncScheduler;
  daemon: FakeDaemon;
  timers: FakeTimers;
  fetchUrls: string[];
  failures: RunResult[];
  logs: string[];
  setSettings(settings: SyncSettings): void;
  setInvalid(error: string): void;
}

interface HarnessOptions {
  settings?: SyncSettings;
  invalidError?: string;
  readSettingsOverride?: () => Promise<SettingsRead>;
  fetchOverride?: (url: string) => Promise<unknown>;
  initialProfiles?: readonly AgentProfileLike[];
  tamperPatch?: ((profiles: AgentProfileLike[]) => AgentProfileLike[]) | null;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const daemon = new FakeDaemon(options.initialProfiles ?? []);
  daemon.tamper = options.tamperPatch ?? null;
  const timers = new FakeTimers();
  const fetchUrls: string[] = [];
  const failures: RunResult[] = [];
  const logs: string[] = [];
  let settingsRead: { status: "ready"; values: SyncSettings } | { status: "invalid"; error: string } =
    options.invalidError !== undefined
      ? { status: "invalid", error: options.invalidError }
      : { status: "ready", values: options.settings ?? makeSettings() };

  const scheduler = new ProfileSyncScheduler({
    readSettings: async () => {
      if (options.readSettingsOverride) return options.readSettingsOverride();
      return settingsRead.status === "ready"
        ? { status: "ready", values: { ...settingsRead.values } }
        : settingsRead;
    },
    fetchPayload: async (url: string) => {
      fetchUrls.push(url);
      if (options.fetchOverride) return options.fetchOverride(url);
      return cloneUnknown(FIXTURE);
    },
    onFailure: async (result: RunResult) => {
      failures.push(result);
    },
    log: (message: string) => {
      logs.push(message);
    },
    now: () => new Date(FIXED_NOW_MS),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  return {
    scheduler,
    daemon,
    timers,
    fetchUrls,
    failures,
    logs,
    setSettings: (settings) => {
      settingsRead = { status: "ready", values: settings };
    },
    setInvalid: (error) => {
      settingsRead = { status: "invalid", error };
    },
  };
}

function requireLastRun(scheduler: ProfileSyncScheduler): RunResult {
  const last = scheduler.status().lastRun;
  if (!last) throw new Error("expected a lastRun");
  return last;
}

test("not armed: status is unarmed and nothing is fetched", async () => {
  const harness = makeHarness();
  const status = harness.scheduler.status();
  assert.equal(status.armed, false);
  assert.equal(status.running, false);
  assert.equal(status.nextRunAt, null);
  assert.equal(status.lastRun, null);
  assert.deepEqual(harness.fetchUrls, []);
  assert.equal(harness.daemon.getCalls, 0);
  assert.equal(harness.daemon.patchCalls, 0);
  await harness.scheduler.dispose();
});

test("attach triggers one startup run that patches once", async () => {
  const harness = makeHarness();
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.fetchUrls.length, 1);
  assert.equal(harness.fetchUrls[0], DEFAULT_PAYLOAD_URL);
  assert.equal(harness.daemon.getCalls, 1);
  assert.equal(harness.daemon.patchCalls, 1);
  assert.deepEqual(
    harness.daemon.profiles.map((profile) => profile.id),
    MANAGED_PROFILES.map((definition) => definition.id),
  );
  for (const profile of harness.daemon.profiles) {
    assert.equal(profile.provider, OPENCODE_PROVIDER);
    assert.equal("modeId" in profile, false);
  }
  const last = requireLastRun(harness.scheduler);
  assert.equal(last.outcome, "updated");
  assert.equal(last.trigger, "startup");
  await harness.scheduler.dispose();
});

test("second run with unchanged payload patches zero times and reports unchanged", async () => {
  const harness = makeHarness();
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.daemon.patchCalls, 1);
  const result = await harness.scheduler.runNow();
  assert.equal(result.outcome, "unchanged");
  assert.equal(result.trigger, "manual");
  assert.equal(harness.daemon.patchCalls, 1);
  assert.equal(harness.fetchUrls.length, 2);
  assert.deepEqual(harness.failures, []);
  await harness.scheduler.dispose();
});

test("runNow while a run is in flight returns the same result and fetches once", async () => {
  let resolvePayload!: (value: unknown) => void;
  const blocked = new Promise<unknown>((resolve) => {
    resolvePayload = resolve;
  });
  const harness = makeHarness({ fetchOverride: () => blocked });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.fetchUrls.length, 1);
  assert.equal(harness.scheduler.status().running, true);
  const first = harness.scheduler.runNow();
  const second = harness.scheduler.runNow();
  await flush();
  assert.equal(harness.fetchUrls.length, 1);
  resolvePayload(cloneUnknown(FIXTURE));
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.strictEqual(firstResult, secondResult);
  assert.equal(firstResult.outcome, "updated");
  assert.equal(harness.fetchUrls.length, 1);
  assert.equal(harness.daemon.patchCalls, 1);
  await harness.scheduler.dispose();
});

test("after a run the timer delay equals intervalHours * 3600000", async () => {
  const harness = makeHarness({ settings: makeSettings({ intervalHours: 6 }) });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.timers.lastDelay, 6 * HOUR_MS);
  assert.equal(harness.timers.activeCount, 1);
  assert.equal(
    harness.scheduler.status().nextRunAt,
    new Date(FIXED_NOW_MS + 6 * HOUR_MS).toISOString(),
  );
  await harness.scheduler.dispose();
});

test("scheduleEnabled false arms no timer and nextRunAt stays null", async () => {
  const harness = makeHarness({ settings: makeSettings({ scheduleEnabled: false }) });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.fetchUrls.length, 1);
  assert.equal(harness.daemon.patchCalls, 1);
  assert.equal(harness.timers.handles.length, 0);
  assert.equal(harness.scheduler.status().scheduleEnabled, false);
  assert.equal(harness.scheduler.status().nextRunAt, null);
  await harness.scheduler.dispose();
});

test("onSettingsChanged: plan change runs immediately, interval-only change only reschedules", async () => {
  const harness = makeHarness({ settings: makeSettings({ plan: "go", intervalHours: 4 }) });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.fetchUrls.length, 1);
  const startupRun = requireLastRun(harness.scheduler);

  harness.setSettings(makeSettings({ plan: "go-plus", intervalHours: 4 }));
  await harness.scheduler.onSettingsChanged();
  await flush();
  assert.equal(harness.fetchUrls.length, 2);
  const settingsRun = requireLastRun(harness.scheduler);
  assert.equal(settingsRun.trigger, "settings");
  assert.equal(settingsRun.plan, "go-plus");
  assert.notStrictEqual(settingsRun, startupRun);

  const fetchesBefore = harness.fetchUrls.length;
  harness.setSettings(makeSettings({ plan: "go-plus", intervalHours: 9 }));
  await harness.scheduler.onSettingsChanged();
  await flush();
  assert.equal(harness.fetchUrls.length, fetchesBefore);
  assert.strictEqual(requireLastRun(harness.scheduler), settingsRun);
  assert.equal(harness.timers.lastDelay, 9 * HOUR_MS);
  assert.equal(harness.timers.activeCount, 1);
  await harness.scheduler.dispose();
});

test("fetch failure reports failed, notifies once, and never patches", async () => {
  const harness = makeHarness({
    fetchOverride: async () => {
      throw new Error("network down");
    },
  });
  harness.scheduler.attach(harness.daemon);
  const result = await harness.scheduler.runNow();
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /network down/);
  assert.equal(harness.failures.length, 1);
  assert.strictEqual(harness.failures[0], result);
  assert.equal(harness.daemon.patchCalls, 0);
  assert.equal(harness.daemon.getCalls, 0);
  assert.equal(harness.fetchUrls.length, 1);
  await harness.scheduler.dispose();
});

test("patch result missing the new model reports failed", async () => {
  const harness = makeHarness({
    tamperPatch: (profiles) => profiles.filter((profile) => profile.id !== "opencode-go-heavy"),
  });
  harness.scheduler.attach(harness.daemon);
  const result = await harness.scheduler.runNow();
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /did not keep/);
  assert.ok(result.message.includes("opencode-go-heavy"));
  assert.equal(harness.daemon.patchCalls, 1);
  assert.equal(harness.failures.length, 1);
  await harness.scheduler.dispose();
});

test("invalid settings fail without fetching", async () => {
  const harness = makeHarness({ invalidError: "boom: bad settings" });
  harness.scheduler.attach(harness.daemon);
  const result = await harness.scheduler.runNow();
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /settings are invalid/i);
  assert.equal(harness.fetchUrls.length, 0);
  assert.equal(harness.daemon.getCalls, 0);
  assert.equal(harness.daemon.patchCalls, 0);
  assert.equal(harness.failures.length, 1);
  await harness.scheduler.dispose();
});

test("dispose clears the armed timer", async () => {
  const harness = makeHarness();
  harness.scheduler.attach(harness.daemon);
  await flush();
  const handle = harness.timers.lastHandle();
  if (handle === null) throw new Error("expected an armed timer");
  assert.equal(handle.cleared, false);
  await harness.scheduler.dispose();
  assert.equal(handle.cleared, true);
  assert.ok(harness.timers.cleared.includes(handle));
  assert.equal(harness.timers.activeCount, 0);
  assert.equal(harness.scheduler.status().nextRunAt, null);
});

test("dispose during an in-flight run skips the patch and resolves after the run", async () => {
  let resolvePayload!: (value: unknown) => void;
  const blocked = new Promise<unknown>((resolve) => {
    resolvePayload = resolve;
  });
  const harness = makeHarness({ fetchOverride: () => blocked });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.fetchUrls.length, 1);
  assert.equal(harness.scheduler.status().running, true);

  const running = harness.scheduler.runNow();
  const disposing = harness.scheduler.dispose();
  resolvePayload(cloneUnknown(FIXTURE));
  const result = await running;
  await disposing;

  assert.equal(result.outcome, "skipped");
  assert.equal(harness.daemon.patchCalls, 0);
  assert.deepEqual(harness.failures, []);
  const last = requireLastRun(harness.scheduler);
  assert.equal(last.outcome, "skipped");
  assert.equal(harness.scheduler.status().running, false);
  assert.equal(harness.scheduler.status().nextRunAt, null);
  assert.equal(harness.timers.activeCount, 0);
});

test("attach survives readSettings rejecting: armed, one failed run, no fetch", async () => {
  const harness = makeHarness({
    readSettingsOverride: async () => {
      throw new Error("settings store unavailable");
    },
  });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.scheduler.status().armed, true);
  assert.deepEqual(harness.fetchUrls, []);
  assert.equal(harness.daemon.getCalls, 0);
  assert.equal(harness.daemon.patchCalls, 0);
  const last = requireLastRun(harness.scheduler);
  assert.equal(last.outcome, "failed");
  assert.match(last.message, /settings are invalid/i);
  assert.equal(harness.failures.length, 1);
  await harness.scheduler.dispose();
});

test("onSettingsChanged with invalid settings clears the armed timer", async () => {
  const harness = makeHarness();
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.timers.activeCount, 1);
  const startupRun = requireLastRun(harness.scheduler);
  const fetchesBefore = harness.fetchUrls.length;

  harness.setInvalid("bad settings");
  await harness.scheduler.onSettingsChanged();
  await flush();

  assert.equal(harness.timers.activeCount, 0);
  assert.equal(harness.scheduler.status().nextRunAt, null);
  assert.equal(harness.fetchUrls.length, fetchesBefore);
  assert.strictEqual(requireLastRun(harness.scheduler), startupRun);
  await harness.scheduler.dispose();
});

const HEAVY_MODEL = fixtureTiers(FIXTURE, "go", "general").heavy;

function thinkingModels(levels: Record<string, string[] | null>): ProviderModels {
  return {
    models: Object.entries(levels).map(([id, ids]) => ({
      id,
      thinkingOptions: ids === null ? null : ids.map((optionId) => ({ id: optionId })),
    })),
  };
}

function staleHeavy(thinkingOptionId: string): AgentProfileLike {
  return {
    id: "opencode-go-heavy",
    name: "My Heavy",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/old-heavy-model",
    thinkingOptionId,
    options: { auto_accept: true },
  };
}

async function syncStaleHeavy(
  thinkingOptionId: string,
  models: () => Promise<ProviderModels>,
): Promise<{ heavy: AgentProfileLike; run: RunResult; harness: Harness }> {
  const harness = makeHarness({ initialProfiles: [staleHeavy(thinkingOptionId)] });
  harness.daemon.models = models;
  harness.scheduler.attach(harness.daemon);
  await flush();
  const heavy = harness.daemon.profiles.find((profile) => profile.id === "opencode-go-heavy");
  if (!heavy) throw new Error("heavy profile missing");
  const run = requireLastRun(harness.scheduler);
  await harness.scheduler.dispose();
  return { heavy, run, harness };
}

test("model change resets a thinking level the new model does not offer", async () => {
  const { heavy, run, harness } = await syncStaleHeavy("max", async () =>
    thinkingModels({ [HEAVY_MODEL]: ["default", "low", "high"] }),
  );
  assert.equal(harness.daemon.listModelsCalls, 1);
  assert.equal(heavy.model, HEAVY_MODEL);
  assert.equal("thinkingOptionId" in heavy, false);
  assert.deepEqual(heavy.options, { auto_accept: true });
  assert.equal(heavy.name, "My Heavy");
  const change = run.changes.find((entry) => entry.id === "opencode-go-heavy");
  assert.equal(change?.droppedThinkingOptionId, "max");
  assert.match(run.message, /thinking level max unsupported/);
});

test("model change keeps a thinking level the new model offers", async () => {
  const { heavy, run } = await syncStaleHeavy("high", async () =>
    thinkingModels({ [HEAVY_MODEL]: ["default", "high"] }),
  );
  assert.equal(heavy.thinkingOptionId, "high");
  const change = run.changes.find((entry) => entry.id === "opencode-go-heavy");
  assert.equal(change !== undefined && "droppedThinkingOptionId" in change, false);
});

test("a model with no thinking levels drops the kept level", async () => {
  const { heavy } = await syncStaleHeavy("high", async () => thinkingModels({ [HEAVY_MODEL]: null }));
  assert.equal("thinkingOptionId" in heavy, false);
});

test("a model missing from the catalog keeps the thinking level", async () => {
  const { heavy } = await syncStaleHeavy("max", async () => thinkingModels({}));
  assert.equal(heavy.thinkingOptionId, "max");
  assert.equal(heavy.model, HEAVY_MODEL);
});

test("a failed model lookup keeps the thinking level and still syncs the model", async () => {
  for (const models of [
    async (): Promise<ProviderModels> => {
      throw new Error("provider offline");
    },
    async (): Promise<ProviderModels> => ({ models: null, error: "provider offline" }),
  ]) {
    const { heavy, run } = await syncStaleHeavy("max", models);
    assert.equal(heavy.thinkingOptionId, "max");
    assert.equal(heavy.model, HEAVY_MODEL);
    assert.equal(run.outcome, "updated");
  }
});

test("the model catalog is not read when no profile with a thinking level changes model", async () => {
  const harness = makeHarness();
  harness.scheduler.attach(harness.daemon);
  await flush();
  await harness.scheduler.runNow();
  assert.equal(harness.daemon.listModelsCalls, 0);
  await harness.scheduler.dispose();
});
