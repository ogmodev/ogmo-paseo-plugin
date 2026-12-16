import { TIERS, type Plan, type Tier, type TierOverrides, type TierProfile } from "./contract";

export interface ManagedProfileDefinition {
  id: string;
  tier: Tier;
  name: string;
  notes: string;
}

export const OPENCODE_PROVIDER = "opencode";

/** Maps a managed profile's tier to the OGMO tier whose model that profile carries. */
export type TierMap = Record<Tier, Tier>;

/**
 * Named tier-mapping profiles, mirroring the OpenCode plugin's opinionated
 * presets. `standard` is the identity mapping and the published default:
 * each profile carries its own tier's model. `budget` ratchets every profile
 * one tier down (clamped at `free`, so no profile can go below it). `free`
 * puts every profile on the free tier. Per-tier overrides overlay a profile.
 */
export const TIER_PROFILE_MAPS: Record<TierProfile, TierMap> = {
  standard: { heavy: "heavy", balanced: "balanced", light: "light", free: "free" },
  budget: { heavy: "balanced", balanced: "light", light: "free", free: "free" },
  free: { heavy: "free", balanced: "free", light: "free", free: "free" },
};

/** The effective tier map for a profile plus optional per-tier overrides. Overrides win. */
export function resolveTierMap(profile: TierProfile, overrides: TierOverrides = {}): TierMap {
  const result: TierMap = { ...TIER_PROFILE_MAPS[profile] };
  for (const tier of TIERS) {
    const override = overrides[tier];
    if (override !== undefined) {
      result[tier] = override;
    }
  }
  return result;
}

/** Re-keys payload tier models through a tier map: each profile tier gets its mapped tier's model. */
export function applyTierMap<Models extends Record<Tier, string>>(
  models: Models,
  map: TierMap,
): Models {
  return Object.fromEntries(TIERS.map((tier) => [tier, models[map[tier]]])) as Models;
}

/**
 * Per-model economics from the payload's `explanations`, normalized for notes.
 * `null` means the payload publishes no figure; `"unlimited"` is the payload's own marker.
 */
export interface TierStats {
  monthlyAllowance: number | "unlimited" | null;
  turnCostUsd: number | null;
  /** Percentage of the monthly allowance per 1,000 requests. */
  quotaBurnPct: number | null;
  requestsPer5h: number | "unlimited" | null;
  requestsPerMonth: number | "unlimited" | null;
}

const PLAN_LABELS: Record<Plan, string> = {
  go: "Go",
  "go-plus": "Go Plus",
  "go-teams": "Go Teams",
};

// OpenCode Go window fractions of the monthly allowance, as modeled by the
// optimizer: a 5-hour session window is 20% of monthly, a week is 50%.
const SESSION_WINDOW_FRACTION = 0.2;
const WEEKLY_WINDOW_FRACTION = 0.5;

function formatMoney(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatTurnCost(value: number): string {
  return value === 0 ? "$0" : `$${value.toFixed(4)}`;
}

function requestRateClause(label: string, value: number | "unlimited"): string {
  return value === "unlimited"
    ? `unlimited requests ${label}`
    : `about ${Math.round(value)} requests ${label}`;
}

export interface ProfileNotesContext {
  plan: Plan;
  /** The OGMO tier whose model this profile carries after the tier mapping. */
  effectiveTier: Tier;
  /** The effective model id the profile carries. */
  model: string;
  stats: TierStats | null;
}

/**
 * Builds the delegation notes for one managed profile: the base when-to-use
 * guidance plus the plan, the carried model's dollar allocations per window
 * (5-hour session, weekly, monthly), request rates, and burn rates, ending
 * with advice to weigh whether the burn is worth it. Regenerated every sync
 * so the figures always match the current plan, model, and tier mapping.
 */
export function buildProfileNotes(
  definition: ManagedProfileDefinition,
  context: ProfileNotesContext,
): string {
  const planLabel = PLAN_LABELS[context.plan];
  const sentences: string[] = [
    definition.notes,
    `On the ${planLabel} plan, this profile carries ${context.model}, the ${context.effectiveTier} tier model.`,
  ];
  const stats = context.stats;
  if (stats) {
    if (typeof stats.monthlyAllowance === "number") {
      sentences.push(
        `Dollar allocation on ${planLabel}: ${formatMoney(stats.monthlyAllowance * SESSION_WINDOW_FRACTION)} per 5-hour session window (20% of monthly), ${formatMoney(stats.monthlyAllowance * WEEKLY_WINDOW_FRACTION)} per week (50%), ${formatMoney(stats.monthlyAllowance)} per month.`,
      );
    } else if (stats.monthlyAllowance === "unlimited") {
      sentences.push(`Dollar allocation on ${planLabel}: unlimited.`);
    } else {
      sentences.push(`No dollar allowance on ${planLabel} for this model.`);
    }

    const rates: string[] = [];
    if (stats.requestsPer5h !== null) {
      rates.push(requestRateClause("per 5 hours", stats.requestsPer5h));
    }
    if (stats.requestsPerMonth !== null) {
      rates.push(requestRateClause("per month", stats.requestsPerMonth));
    }
    if (rates.length > 0) {
      sentences.push(`Request rates: ${rates.join(", ")}.`);
    }

    const burn: string[] = [];
    if (stats.turnCostUsd !== null) {
      burn.push(
        stats.turnCostUsd === 0
          ? "$0 per request"
          : `about ${formatTurnCost(stats.turnCostUsd)} per request`,
      );
    }
    if (stats.quotaBurnPct !== null) {
      burn.push(`${stats.quotaBurnPct.toFixed(2)}% of the monthly allowance per 1,000 requests`);
    }
    if (burn.length > 0) {
      sentences.push(`Burn: ${burn.join(", ")}.`);
    }
  }
  sentences.push(
    "Before delegating work to this profile, consider whether the quota burn is worth it for the task; prefer the lowest tier that can do the work adequately.",
  );
  return sentences.join(" ");
}

export const MANAGED_PROFILES: readonly ManagedProfileDefinition[] = [
  {
    id: "opencode-go-heavy",
    tier: "heavy",
    name: "OpenCode Go Heavy",
    notes:
      "Heavy tier. Use for the hardest work: multi-file architecture, deep debugging, and complex refactors where quality matters more than latency or cost.",
  },
  {
    id: "opencode-go-balanced",
    tier: "balanced",
    name: "OpenCode Go Balanced",
    notes:
      "Balanced tier. Use for ordinary implementation work: feature slices, tests, and refactors with a clear specification.",
  },
  {
    id: "opencode-go-light",
    tier: "light",
    name: "OpenCode Go Light",
    notes:
      "Light tier. Use for mechanical or high-volume work: renames, formatting, boilerplate, quick lookups, and first-pass triage.",
  },
  {
    id: "opencode-go-free",
    tier: "free",
    name: "OpenCode Go Free",
    notes:
      "Free tier. Use for throwaway or exploratory zero-cost work, and as a fallback when subscription quotas are exhausted.",
  },
];
