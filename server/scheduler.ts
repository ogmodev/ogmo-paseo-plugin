import type {
  ProfileChange,
  RunResult,
  SyncSettings,
  SyncStatus,
  Tier,
} from "../shared/contract";
import {
  MANAGED_PROFILES,
  applyTierMap,
  buildProfileNotes,
  resolveTierMap,
} from "../shared/profiles";
import { selectTiers, type TierModels } from "./payload";
import {
  needsThinkingSupport,
  reconcileProfiles,
  type AgentProfileLike,
  type ThinkingSupport,
} from "./reconcile";

const HOUR_MS = 60 * 60 * 1000;

/** The slice of the Paseo SDK the scheduler needs. `PaseoApi` satisfies it. */
export interface DaemonConfigClient {
  config: {
    get(): Promise<{ config: { agentProfiles?: AgentProfileLike[] } }>;
    patch(patch: { agentProfiles: AgentProfileLike[] }): Promise<{
      config: { agentProfiles?: AgentProfileLike[] };
    }>;
  };
  providers: {
    listModels(provider: "opencode"): Promise<ProviderModels>;
  };
}

/** The slice of a provider model listing the scheduler reads. */
export interface ProviderModels {
  models?: Array<{ id: string; thinkingOptions?: Array<{ id: string }> | null }> | null;
  error?: string | null;
}

function toThinkingSupport(listing: ProviderModels): ThinkingSupport {
  const byModel = new Map<string, readonly string[]>();
  for (const model of listing.models ?? []) {
    byModel.set(model.id, (model.thinkingOptions ?? []).map((option) => option.id));
  }
  return (model) => byModel.get(model);
}

export type SettingsRead =
  | { status: "ready"; values: SyncSettings }
  | { status: "invalid"; error: string };

export interface SchedulerDeps {
  readSettings(): Promise<SettingsRead>;
  fetchPayload(url: string): Promise<unknown>;
  onFailure(result: RunResult): Promise<void>;
  log(message: string): void;
  now?(): Date;
  setTimer?(callback: () => void, delayMs: number): unknown;
  clearTimer?(handle: unknown): void;
}

type Trigger = RunResult["trigger"];

function selectionKey(settings: SyncSettings): string {
  // Keyed on the effective map so redundant overrides do not trigger a sync.
  return JSON.stringify([
    settings.plan,
    settings.workload,
    settings.payloadUrl,
    resolveTierMap(settings.tierProfile, settings.tierOverrides),
  ]);
}

function describeChanges(changes: readonly ProfileChange[]): string {
  return changes
    .map((change) =>
      change.action === "created"
        ? `created ${change.id} (${change.to})`
        : `updated ${change.id} (${change.from ?? "none"} -> ${change.to})${
            change.droppedThinkingOptionId === undefined
              ? ""
              : `, thinking level ${change.droppedThinkingOptionId} unsupported so reset to the model default`
          }${change.notesChanged ? ", notes refreshed" : ""}${
            change.seededAutoAccept ? ", auto-accept seeded" : ""
          }${
            change.seededThinkingOptionId === undefined
              ? ""
              : `, thinking level ${change.seededThinkingOptionId} seeded`
          }`,
    )
    .join("; ");
}

/**
 * Keeps the four managed agent profiles in line with the optimizer payload.
 *
 * The scheduler stays unarmed until the server entry passes it a daemon client via
 * `attach()`. Since Paseo 0.23 that is `server.paseo`, the plugin's long-lived
 * service-account client, attached at startup: handler-scoped clients are disposed
 * when their handler returns and cannot drive scheduled runs. Attaching at startup
 * arms the schedule on every host, including headless ones with no connected app.
 */
export class ProfileSyncScheduler {
  private paseo: DaemonConfigClient | null = null;
  private settings: SyncSettings | null = null;
  private timer: unknown = null;
  private nextRunAt: Date | null = null;
  private inFlight: Promise<RunResult> | null = null;
  private lastRun: RunResult | null = null;
  private disposed = false;
  private ready: Promise<void> = Promise.resolve();
  private settingsReadSeq = 0;

  constructor(private readonly deps: SchedulerDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /**
   * Reads which thinking levels each OpenCode model offers. A failed lookup keeps every
   * profile's thinking level as it is (and says so), rather than guessing.
   */
  private async readThinkingSupport(paseo: DaemonConfigClient): Promise<ThinkingSupport | undefined> {
    try {
      const listing = await paseo.providers.listModels("opencode");
      if (listing.error) throw new Error(listing.error);
      return toThinkingSupport(listing);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(
        `[ogmo-paseo-plugin] Could not read OpenCode model thinking levels; keeping existing levels: ${reason}`,
      );
      return undefined;
    }
  }

  attach(paseo: DaemonConfigClient): void {
    if (!paseo) {
      // A host that ignores the 0.23 minimum passes no long-lived client; log
      // it instead of silently staying unarmed forever.
      this.deps.log("No daemon client passed to attach(); scheduler stays unarmed");
      return;
    }
    if (this.paseo || this.disposed) return;
    this.paseo = paseo;
    this.deps.log("Daemon client attached; scheduler armed");
    // `refreshSettings` bumps the sequence synchronously before its first
    // await, so this is the startup read's sequence. If a settings-change
    // read superseded it and already succeeded, its late rejection must not
    // wipe the newer snapshot.
    const startupSeq = this.settingsReadSeq + 1;
    this.ready = this.refreshSettings().catch((error: unknown) => {
      if (this.settingsReadSeq === startupSeq) this.settings = null;
      this.deps.log(`Could not read settings: ${String(error)}`);
    });
    this.ready
      .then(() => this.runAndReschedule("startup"))
      .catch((error: unknown) => this.deps.log(`Startup sync failed: ${String(error)}`));
  }

  /** Re-reads settings. A changed plan, workload, tier mapping, or URL syncs at once; other changes only reschedule. */
  async onSettingsChanged(): Promise<void> {
    const previous = this.settings;
    await this.refreshSettings();
    if (!this.paseo || this.disposed) return;
    if (!this.settings) {
      // Invalid settings must not leave the old schedule firing into failed runs.
      this.clearTimer();
      return;
    }
    if (!previous || selectionKey(previous) !== selectionKey(this.settings)) {
      await this.runAndReschedule("settings");
      return;
    }
    this.reschedule();
  }

  async runNow(): Promise<RunResult> {
    await this.ready;
    return this.runAndReschedule("manual");
  }

  status(): SyncStatus {
    return {
      armed: this.paseo !== null,
      running: this.inFlight !== null,
      scheduleEnabled: this.settings?.scheduleEnabled ?? true,
      nextRunAt: this.nextRunAt?.toISOString() ?? null,
      lastRun: this.lastRun,
    };
  }

  /** Stops scheduling and waits for a run in flight, so no config write lands after cleanup. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearTimer();
    // Await the startup read too: its `.then` starts the startup run, which
    // then observes `disposed` and settles as skipped instead of patching
    // after cleanup. That run's promise is `inFlight`, awaited next.
    await this.ready;
    await this.inFlight;
  }

  private async refreshSettings(): Promise<void> {
    // Overlapping reads (startup attach vs a settings-change callback) must
    // not let a slow older read overwrite a newer snapshot.
    const seq = ++this.settingsReadSeq;
    const read = await this.deps.readSettings();
    if (seq !== this.settingsReadSeq) return;
    if (read.status === "ready") {
      this.settings = read.values;
      return;
    }
    this.deps.log(`Settings are invalid: ${read.error}`);
    this.settings = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      (this.deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout)))(this.timer);
    }
    this.timer = null;
    this.nextRunAt = null;
  }

  private reschedule(): void {
    this.clearTimer();
    if (this.disposed || !this.paseo || !this.settings?.scheduleEnabled) return;
    const intervalMs = this.settings.intervalHours * HOUR_MS;
    const lastAt = this.lastRun ? Date.parse(this.lastRun.at) : this.now().getTime();
    const dueAt = Math.max(this.now().getTime(), lastAt + intervalMs);
    this.nextRunAt = new Date(dueAt);
    const delay = dueAt - this.now().getTime();
    const setTimer = this.deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.timer = setTimer(() => {
      this.timer = null;
      this.runAndReschedule("schedule").catch((error: unknown) =>
        this.deps.log(`Scheduled sync failed: ${String(error)}`),
      );
    }, delay);
  }

  private async runAndReschedule(trigger: Trigger): Promise<RunResult> {
    // A run already in flight answers every caller, so overlapping triggers never
    // read-modify-write the profile list concurrently.
    if (this.inFlight) return this.inFlight;
    this.clearTimer();
    this.inFlight = this.run(trigger);
    try {
      const result = await this.inFlight;
      this.lastRun = result;
      return result;
    } finally {
      this.inFlight = null;
      this.reschedule();
    }
  }

  private async run(trigger: Trigger): Promise<RunResult> {
    const settings = this.settings;
    const at = this.now().toISOString();
    const base = {
      at,
      trigger,
      plan: settings?.plan ?? "go",
      workload: settings?.workload ?? "general",
      tierProfile: settings?.tierProfile ?? "standard",
      tierOverrides: settings?.tierOverrides ?? {},
    } as const;

    const fail = async (message: string, tiers: TierModels | null, generatedAt: string | null) => {
      const result: RunResult = {
        ...base,
        outcome: "failed",
        message,
        payloadGeneratedAt: generatedAt,
        tiers,
        changes: [],
      };
      console.error(`[ogmo-paseo-plugin] Sync failed (${trigger}): ${message}`);
      try {
        await this.deps.onFailure(result);
      } catch (error) {
        console.error("[ogmo-paseo-plugin] Failure notification failed", error);
      }
      return result;
    };

    const skipped = (): RunResult => ({
      ...base,
      outcome: "skipped",
      message: "The plugin is stopping",
      payloadGeneratedAt: null,
      tiers: null,
      changes: [],
    });

    if (this.disposed) return skipped();
    if (!this.paseo) return fail("The scheduler is not armed yet", null, null);
    if (!settings) return fail("Plugin settings are invalid; open the plugin settings to fix them", null, null);

    let tiers: TierModels;
    let generatedAt: string | null;
    let notesByTier: Partial<Record<Tier, string>>;
    const skippedTiers: Tier[] = [];
    try {
      const selection = selectTiers(
        await this.deps.fetchPayload(settings.payloadUrl),
        settings.plan,
        settings.workload,
      );
      // The tier mapping picks which payload tier's model each profile carries,
      // so every tier below is the effective (post-mapping) model per profile,
      // and each profile's notes quote its carried model's economics.
      const tierMap = resolveTierMap(settings.tierProfile, settings.tierOverrides);
      tiers = applyTierMap(selection.tiers, tierMap);
      const notesEntries: Array<[Tier, string]> = [];
      for (const definition of MANAGED_PROFILES) {
        const effectiveTier = tierMap[definition.tier];
        const model = tiers[definition.tier];
        if (model === null) {
          skippedTiers.push(definition.tier);
          continue;
        }
        notesEntries.push([
          definition.tier,
          buildProfileNotes(definition, {
            plan: settings.plan,
            effectiveTier,
            model,
            stats: selection.stats[effectiveTier],
          }),
        ]);
      }
      notesByTier = Object.fromEntries(notesEntries);
      generatedAt = selection.generatedAt;
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), null, null);
    }

    const skippedNote =
      skippedTiers.length > 0
        ? `skipped ${skippedTiers.join(", ")} (mapped tier has no model in the payload)`
        : null;
    if (skippedNote !== null) {
      this.deps.log(`Warning (${trigger}): ${skippedNote}`);
    }

    try {
      const { config } = await this.paseo.config.get();
      const current = config.agentProfiles ?? [];
      const thinkingSupport = needsThinkingSupport(current, tiers)
        ? await this.readThinkingSupport(this.paseo)
        : undefined;
      const { profiles, changes } = reconcileProfiles(current, tiers, {
        thinkingSupport,
        notesByTier,
        seedAutoAccept: true,
        seedHighestThinking: true,
      });
      if (changes.length === 0) {
        const message =
          skippedNote === null
            ? "All four profiles already match the payload"
            : `${MANAGED_PROFILES.length - skippedTiers.length} managed profile(s) already match the payload; ${skippedNote}`;
        this.deps.log(`${message} (${trigger})`);
        return { ...base, outcome: "unchanged", message, payloadGeneratedAt: generatedAt, tiers, changes };
      }

      if (this.disposed) return skipped();
      const patched = await this.paseo.config.patch({ agentProfiles: profiles });
      const stored = new Map((patched.config.agentProfiles ?? []).map((profile) => [profile.id, profile.model]));
      const missing = changes.filter((change) => stored.get(change.id) !== change.to);
      if (missing.length > 0) {
        return fail(
          `The daemon did not keep ${missing.map((change) => change.id).join(", ")} after the patch`,
          tiers,
          generatedAt,
        );
      }

      const message =
        skippedNote === null
          ? describeChanges(changes)
          : `${describeChanges(changes)}; ${skippedNote}`;
      this.deps.log(`Synced (${trigger}): ${message}`);
      return { ...base, outcome: "updated", message, payloadGeneratedAt: generatedAt, tiers, changes };
    } catch (error) {
      return fail(
        `Daemon config update failed: ${error instanceof Error ? error.message : String(error)}`,
        tiers,
        generatedAt,
      );
    }
  }
}
