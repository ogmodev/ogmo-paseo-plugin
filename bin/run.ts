import { HeadlessSyncError, type DaemonConnection } from "./client";
import type { DaemonTarget } from "./target";

export const TIER_KEYS = ["heavy", "balanced", "light", "free"] as const;

export interface SyncRunDeps {
  resolveTarget(home: string): Promise<DaemonTarget>;
  connect(target: DaemonTarget): Promise<DaemonConnection>;
  log(line: string): void;
  error(line: string): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new HeadlessSyncError(message);
}

function profileCount(config: unknown): number | null {
  if (!isRecord(config) || !Array.isArray(config.agentProfiles)) return null;
  return config.agentProfiles.length;
}

/** Validates the status returned by `profiles.sync-now`. Prints no secret material. */
export function validateSyncStatus(result: unknown): {
  outcome: "updated" | "unchanged";
  message: string;
  tiers: Record<string, string | null>;
} {
  if (!isRecord(result)) fail("profiles.sync-now returned no status object");
  if (result.armed !== true) fail("The OGMO scheduler is not armed after profiles.sync-now");
  const lastRun = result.lastRun;
  if (!isRecord(lastRun)) fail("profiles.sync-now returned no lastRun");
  const outcome = lastRun.outcome;
  if (outcome !== "updated" && outcome !== "unchanged") {
    fail(`Sync ${String(outcome)}: ${String(lastRun.message ?? "no reason given")}`);
  }
  const tiers = lastRun.tiers;
  if (!isRecord(tiers)) fail("Sync result has no tiers");
  for (const tier of TIER_KEYS) {
    const value = tiers[tier];
    if (value !== null && (typeof value !== "string" || value.length === 0)) {
      fail(`Sync result has no model for tier ${tier}`);
    }
  }
  return {
    outcome,
    message: typeof lastRun.message === "string" ? lastRun.message : "",
    tiers: tiers as Record<string, string | null>,
  };
}

/**
 * Runs the headless sync. `--check` only connects and reads daemon config; a normal run invokes
 * `profiles.sync-now` and verifies the reported status. Returns the process exit code.
 */
export async function run(
  argv: readonly string[],
  home: string,
  deps: SyncRunDeps,
): Promise<number> {
  const check = argv.includes("--check");
  const unknown = argv.filter((argument) => argument !== "--check");
  if (unknown.length > 0) {
    deps.error(`Unknown argument: ${unknown[0]}`);
    return 2;
  }

  let connection: DaemonConnection | null = null;
  try {
    const target = await deps.resolveTarget(home);
    connection = await deps.connect(target);

    if (check) {
      // Read-only: no plugin RPC, no config patch, no writes of any kind.
      const config = await connection.readConfig();
      const count = profileCount(config);
      deps.log(
        `Daemon reachable via ${target.source} target; config read (no plugin RPC, no writes)${
          count === null ? "" : `; ${count} agent profiles present`
        }.`,
      );
      return 0;
    }

    const result = validateSyncStatus(await connection.invoke("profiles.sync-now", {}));
    deps.log(`OGMO sync ${result.outcome} (${result.message || "no details"}).`);
    deps.log(
      `Tiers: ${TIER_KEYS.map((tier) => `${tier}=${result.tiers[tier] ?? "(none)"}`).join(", ")}`,
    );
    return 0;
  } catch (error) {
    deps.error(`OGMO headless sync failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    if (connection) await connection.close().catch(() => undefined);
  }
}
