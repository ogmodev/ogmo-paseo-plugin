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
    tierProfile: "standard",
    tierOverrides: {},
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
    // Created profiles are seeded with auto-accept; the fake catalog lists
    // no models, so no thinking level can be seeded, and no mode is set.
    assert.deepEqual(profile.options, { auto_accept: true });
    assert.equal("modeId" in profile, false);
    assert.equal("thinkingOptionId" in profile, false);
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

function profileModel(profiles: readonly AgentProfileLike[], id: string): string | undefined {
  return profiles.find((profile) => profile.id === id)?.model;
}

test("budget tier mapping ratchets every profile one tier down", async () => {
  const payloadTiers = fixtureTiers(FIXTURE, "go", "general");
  const harness = makeHarness({ settings: makeSettings({ tierProfile: "budget" }) });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(profileModel(harness.daemon.profiles, "opencode-go-heavy"), payloadTiers.balanced);
  assert.equal(profileModel(harness.daemon.profiles, "opencode-go-balanced"), payloadTiers.light);
  assert.equal(profileModel(harness.daemon.profiles, "opencode-go-light"), payloadTiers.free);
  assert.equal(profileModel(harness.daemon.profiles, "opencode-go-free"), payloadTiers.free);
  const last = requireLastRun(harness.scheduler);
  assert.equal(last.tierProfile, "budget");
  assert.deepEqual(last.tierOverrides, {});
  assert.deepEqual(last.tiers, {
    heavy: payloadTiers.balanced,
    balanced: payloadTiers.light,
    light: payloadTiers.free,
    free: payloadTiers.free,
  });
  await harness.scheduler.dispose();
});

test("a tier override wins over the budget profile for that tier", async () => {
  const payloadTiers = fixtureTiers(FIXTURE, "go", "general");
  const harness = makeHarness({
    settings: makeSettings({ tierProfile: "budget", tierOverrides: { heavy: "heavy" } }),
  });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(profileModel(harness.daemon.profiles, "opencode-go-heavy"), payloadTiers.heavy);
  assert.equal(profileModel(harness.daemon.profiles, "opencode-go-balanced"), payloadTiers.light);
  const last = requireLastRun(harness.scheduler);
  assert.deepEqual(last.tierOverrides, { heavy: "heavy" });
  await harness.scheduler.dispose();
});

test("onSettingsChanged: tier mapping change runs immediately", async () => {
  const payloadTiers = fixtureTiers(FIXTURE, "go", "general");
  const harness = makeHarness({ settings: makeSettings({ tierProfile: "standard" }) });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.fetchUrls.length, 1);
  assert.equal(profileModel(harness.daemon.profiles, "opencode-go-heavy"), payloadTiers.heavy);

  harness.setSettings(makeSettings({ tierProfile: "budget" }));
  await harness.scheduler.onSettingsChanged();
  await flush();
  assert.equal(harness.fetchUrls.length, 2);
  const settingsRun = requireLastRun(harness.scheduler);
  assert.equal(settingsRun.trigger, "settings");
  assert.equal(settingsRun.tierProfile, "budget");
  assert.equal(
    profileModel(harness.daemon.profiles, "opencode-go-heavy"),
    payloadTiers.balanced,
  );
  await harness.scheduler.dispose();
});

function profileNotes(profiles: readonly AgentProfileLike[], id: string): string {
  const found = profiles.find((profile) => profile.id === id);
  if (!found || typeof found.notes !== "string") throw new Error(`no notes on ${id}`);
  return found.notes;
}

test("created profile notes carry plan, allocations, rates, burn, and the worth-it advice", async () => {
  const harness = makeHarness();
  harness.scheduler.attach(harness.daemon);
  await flush();
  const heavyNotes = profileNotes(harness.daemon.profiles, "opencode-go-heavy");
  assert.match(heavyNotes, /On the Go plan/);
  assert.match(heavyNotes, /\$3\.00 per 5-hour session window/);
  assert.match(heavyNotes, /\$7\.50 per week/);
  assert.match(heavyNotes, /\$15\.00 per month/);
  assert.match(heavyNotes, /790 requests per 5 hours/);
  assert.match(heavyNotes, /3950 requests per month/);
  assert.match(heavyNotes, /25\.32% of the monthly allowance per 1,000 requests/);
  assert.match(heavyNotes, /consider whether the quota burn is worth it/);
  const freeNotes = profileNotes(harness.daemon.profiles, "opencode-go-free");
  assert.match(freeNotes, /No dollar allowance on Go/);
  assert.match(freeNotes, /unlimited requests per 5 hours/);
  await harness.scheduler.dispose();
});

test("budget notes quote the carried model's economics, and a plan change refreshes them", async () => {
  const harness = makeHarness({ settings: makeSettings({ tierProfile: "budget" }) });
  harness.scheduler.attach(harness.daemon);
  await flush();
  const heavyNotes = profileNotes(harness.daemon.profiles, "opencode-go-heavy");
  assert.match(heavyNotes, /the balanced tier model/);
  assert.match(heavyNotes, /No dollar allowance on Go/);

  harness.setSettings(makeSettings({ tierProfile: "standard", plan: "go-plus" }));
  await harness.scheduler.onSettingsChanged();
  await flush();
  const refreshed = profileNotes(harness.daemon.profiles, "opencode-go-heavy");
  assert.match(refreshed, /On the Go Plus plan/);
  assert.match(refreshed, /\$60\.00 per month/);
  assert.match(requireLastRun(harness.scheduler).message, /notes refreshed/);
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

test("attach with no client logs and stays unarmed", async () => {
  const harness = makeHarness();
  harness.scheduler.attach(undefined as unknown as DaemonConfigClient);
  assert.equal(harness.scheduler.status().armed, false);
  assert.match(harness.logs.join("\n"), /stays unarmed/);
  await flush();
  assert.deepEqual(harness.fetchUrls, []);
  await harness.scheduler.dispose();
});

test("dispose before the startup read settles skips the startup run", async () => {
  const harness = makeHarness();
  harness.scheduler.attach(harness.daemon);
  await harness.scheduler.dispose();
  await flush();
  assert.deepEqual(harness.fetchUrls, []);
  assert.equal(harness.daemon.patchCalls, 0);
  assert.deepEqual(harness.failures, []);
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

test("a late startup read rejection does not wipe a newer settings snapshot", async () => {
  let rejectStartup!: (error: Error) => void;
  let reads = 0;
  const harness = makeHarness({
    readSettingsOverride: () => {
      reads += 1;
      if (reads === 1) {
        return new Promise<SettingsRead>((_resolve, reject) => {
          rejectStartup = reject;
        });
      }
      return Promise.resolve({ status: "ready" as const, values: makeSettings() });
    },
  });
  harness.scheduler.attach(harness.daemon);
  // A settings-change read supersedes the pending startup read and applies.
  await harness.scheduler.onSettingsChanged();
  await flush();
  assert.equal(requireLastRun(harness.scheduler).trigger, "settings");
  assert.equal(requireLastRun(harness.scheduler).outcome, "updated");

  rejectStartup(new Error("slow startup read failed"));
  await flush();
  // The newer snapshot survives: a manual run still syncs instead of failing
  // on invalid settings.
  const manual = await harness.scheduler.runNow();
  assert.equal(manual.outcome, "unchanged");
  assert.equal(manual.trigger, "manual");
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

test("model change replaces an unsupported thinking level with the highest the new model offers", async () => {
  const { heavy, run, harness } = await syncStaleHeavy("max", async () =>
    thinkingModels({ [HEAVY_MODEL]: ["default", "low", "high"] }),
  );
  assert.equal(harness.daemon.listModelsCalls, 1);
  assert.equal(heavy.model, HEAVY_MODEL);
  assert.equal(heavy.thinkingOptionId, "high");
  assert.equal("modeId" in heavy, false);
  assert.deepEqual(heavy.options, { auto_accept: true });
  assert.equal(heavy.name, "My Heavy");
  const change = run.changes.find((entry) => entry.id === "opencode-go-heavy");
  assert.equal(change?.droppedThinkingOptionId, "max");
  assert.equal(change?.seededThinkingOptionId, "high");
  assert.equal(change?.seededAutoAccept, undefined);
  assert.match(run.message, /thinking level max unsupported/);
  assert.match(run.message, /thinking level high seeded/);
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

test("the model catalog is not read when every profile already sets a thinking level", async () => {
  const payloadTiers = fixtureTiers(FIXTURE, "go", "general");
  const initial: AgentProfileLike[] = MANAGED_PROFILES.map((definition) => ({
    id: definition.id,
    name: definition.name,
    provider: OPENCODE_PROVIDER,
    model: payloadTiers[definition.tier],
    modeId: "plan",
    thinkingOptionId: "default",
    options: { auto_accept: false },
    notes: definition.notes,
  }));
  const harness = makeHarness({ initialProfiles: initial });
  harness.scheduler.attach(harness.daemon);
  await flush();
  await harness.scheduler.runNow();
  assert.equal(harness.daemon.listModelsCalls, 0);
  // Set values are never clobbered by seeding.
  for (const profile of harness.daemon.profiles) {
    assert.equal(profile.modeId, "plan");
    assert.equal(profile.thinkingOptionId, "default");
    assert.deepEqual(profile.options, { auto_accept: false });
  }
  await harness.scheduler.dispose();
});

test("created profiles are seeded with the highest thinking level each model offers", async () => {
  const payloadTiers = fixtureTiers(FIXTURE, "go", "general");
  const harness = makeHarness();
  harness.daemon.models = async () =>
    thinkingModels({
      [payloadTiers.heavy]: ["default", "low", "max"],
      [payloadTiers.balanced]: ["default", "high"],
      [payloadTiers.free]: null,
    });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(profileModel(harness.daemon.profiles, "opencode-go-heavy"), payloadTiers.heavy);
  const byId = new Map(harness.daemon.profiles.map((profile) => [profile.id, profile]));
  assert.equal(byId.get("opencode-go-heavy")?.thinkingOptionId, "max");
  assert.deepEqual(byId.get("opencode-go-heavy")?.options, { auto_accept: true });
  assert.equal(byId.get("opencode-go-balanced")?.thinkingOptionId, "high");
  assert.equal(byId.get("opencode-go-light")?.thinkingOptionId, "high");
  assert.equal("thinkingOptionId" in (byId.get("opencode-go-free") ?? {}), false);
  assert.deepEqual(byId.get("opencode-go-free")?.options, { auto_accept: true });
  await harness.scheduler.dispose();
});

test("empty free tier skips opencode-go-free, logs a warning, notifies no failure, and preserves existing free profile", async () => {
  const payload = cloneUnknown(FIXTURE) as {
    plans: Record<string, { profiles: Record<string, { tiers: Record<string, unknown> }> }>;
  };
  payload.plans.go.profiles.general.tiers.free = "";
  const existingFree: AgentProfileLike = {
    id: "opencode-go-free",
    name: "Existing Free",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/previous-free",
    notes: "kept",
  };
  const harness = makeHarness({
    initialProfiles: [existingFree],
    fetchOverride: async () => cloneUnknown(payload),
  });
  harness.scheduler.attach(harness.daemon);
  await flush();

  assert.deepEqual(harness.failures, []);
  const last = requireLastRun(harness.scheduler);
  assert.equal(last.outcome, "updated");
  assert.equal(last.tiers?.free, null);
  assert.match(last.message, /skipped free/);
  assert.match(harness.logs.join("\n"), /Warning \(startup\): skipped free/);
  assert.deepEqual(
    harness.daemon.profiles.find((profile) => profile.id === "opencode-go-free"),
    existingFree,
  );
  assert.equal(harness.daemon.patchCalls, 1);

  const second = await harness.scheduler.runNow();
  assert.equal(second.outcome, "unchanged");
  assert.match(second.message, /3 managed profile\(s\) already match/);
  assert.match(second.message, /skipped free/);
  assert.equal(harness.daemon.patchCalls, 1);
  assert.deepEqual(harness.failures, []);
  await harness.scheduler.dispose();
});

test("budget mapping with empty free tier skips light and free profiles", async () => {
  const payload = cloneUnknown(FIXTURE) as {
    plans: Record<string, { profiles: Record<string, { tiers: Record<string, unknown> }> }>;
  };
  payload.plans.go.profiles.general.tiers.free = "";
  const harness = makeHarness({
    settings: makeSettings({ tierProfile: "budget" }),
    fetchOverride: async () => cloneUnknown(payload),
  });
  harness.scheduler.attach(harness.daemon);
  await flush();

  assert.deepEqual(harness.failures, []);
  const last = requireLastRun(harness.scheduler);
  assert.equal(last.outcome, "updated");
  assert.equal(last.tiers?.light, null);
  assert.equal(last.tiers?.free, null);
  assert.match(last.message, /skipped light, free/);
  assert.deepEqual(
    harness.daemon.profiles.map((profile) => profile.id),
    ["opencode-go-heavy", "opencode-go-balanced"],
  );
  await harness.scheduler.dispose();
});

test("free mapping with empty free tier skips all profiles without patching or failing", async () => {
  const payload = cloneUnknown(FIXTURE) as {
    plans: Record<string, { profiles: Record<string, { tiers: Record<string, unknown> }> }>;
  };
  payload.plans.go.profiles.general.tiers.free = "";
  const harness = makeHarness({
    settings: makeSettings({ tierProfile: "free" }),
    fetchOverride: async () => cloneUnknown(payload),
  });
  harness.scheduler.attach(harness.daemon);
  await flush();

  assert.deepEqual(harness.failures, []);
  const last = requireLastRun(harness.scheduler);
  assert.equal(last.outcome, "unchanged");
  assert.equal(harness.daemon.patchCalls, 0);
  assert.match(last.message, /0 managed profile\(s\) already match/);
  assert.match(last.message, /skipped heavy, balanced, light, free/);
  await harness.scheduler.dispose();
});

test("needsThinkingSupport ignores null-model tiers", async () => {
  const payload = cloneUnknown(FIXTURE) as {
    plans: Record<string, { profiles: Record<string, { tiers: Record<string, unknown> }> }>;
  };
  payload.plans.go.profiles.general.tiers.free = "";
  const payloadTiers = fixtureTiers(FIXTURE, "go", "general");
  const initial: AgentProfileLike[] = MANAGED_PROFILES.filter((d) => d.tier !== "free").map(
    (definition) => ({
      id: definition.id,
      name: definition.name,
      provider: OPENCODE_PROVIDER,
      model: payloadTiers[definition.tier],
      thinkingOptionId: "default",
      options: { auto_accept: true },
      notes: definition.notes,
    }),
  );
  const harness = makeHarness({
    initialProfiles: initial,
    fetchOverride: async () => cloneUnknown(payload),
  });
  harness.scheduler.attach(harness.daemon);
  await flush();
  assert.equal(harness.daemon.listModelsCalls, 0);
  await harness.scheduler.dispose();
});
