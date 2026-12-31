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

/** A named tier-mapping preset; `custom` is the remaining tier profile. */
export type NamedTierProfile = Exclude<TierProfile, "custom">;

export const NAMED_TIER_PROFILES: readonly NamedTierProfile[] = ["standard", "budget", "free"];

/**
 * Named tier-mapping profiles, mirroring the OpenCode plugin's opinionated
 * presets. `standard` is the identity mapping and the published default:
 * each profile carries its own tier's model. `budget` ratchets every profile
 * one tier down (clamped at `free`, so no profile can go below it). `free`
 * puts every profile on the free tier. `custom` carries no preset of its
 * own: per-tier overrides are materialized against the identity mapping, so
 * the stored overrides alone describe the effective map.
 */
export const TIER_PROFILE_MAPS: Record<NamedTierProfile, TierMap> = {
  standard: { heavy: "heavy", balanced: "balanced", light: "light", free: "free" },
  budget: { heavy: "balanced", balanced: "light", light: "free", free: "free" },
  free: { heavy: "free", balanced: "free", light: "free", free: "free" },
};

/** The effective tier map for a profile plus optional per-tier overrides. Overrides win. */
export function resolveTierMap(profile: TierProfile, overrides: TierOverrides = {}): TierMap {
  const result: TierMap = {
    ...(profile === "custom" ? TIER_PROFILE_MAPS.standard : TIER_PROFILE_MAPS[profile]),
  };
  for (const tier of TIERS) {
    const override = overrides[tier];
    if (override !== undefined) {
      result[tier] = override;
    }
  }
  return result;
}

export interface TierMappingSelection {
  tierProfile: TierProfile;
  tierOverrides: TierOverrides;
}

function tierMapsEqual(a: TierMap, b: TierMap): boolean {
  return TIERS.every((tier) => a[tier] === b[tier]);
}

/** The named preset whose map equals `map`, or null when no preset matches. */
export function namedTierProfileForMap(map: TierMap): NamedTierProfile | null {
  for (const profile of NAMED_TIER_PROFILES) {
    if (tierMapsEqual(map, TIER_PROFILE_MAPS[profile])) {
      return profile;
    }
  }
  return null;
}

/** Overrides against the identity map that reproduce `map` exactly. */
function overridesForMap(map: TierMap): TierOverrides {
  const overrides: TierOverrides = {};
  for (const tier of TIERS) {
    if (map[tier] !== TIER_PROFILE_MAPS.standard[tier]) {
      overrides[tier] = map[tier];
    }
  }
  return overrides;
}

/**
 * Applies a mapping-profile choice. A named preset fully replaces the
 * per-tier picks below it, so stale overrides cannot silently defeat the
 * preset just chosen. `custom` preserves the current effective map by
 * materializing it as overrides.
 */
export function selectTierProfile(
  currentProfile: TierProfile,
  currentOverrides: TierOverrides,
  nextProfile: TierProfile,
): TierMappingSelection {
  if (nextProfile === "custom") {
    return {
      tierProfile: "custom",
      tierOverrides: overridesForMap(resolveTierMap(currentProfile, currentOverrides)),
    };
  }
  return { tierProfile: nextProfile, tierOverrides: {} };
}

/**
 * Applies one per-tier pick. A pick that differs from what the current
 * profile defines activates `custom`, preserving every other tier's current
 * carried model. A pick that brings the map back onto a named preset
 * re-selects that preset and drops the overrides.
 */
export function selectTierOverride(
  currentProfile: TierProfile,
  currentOverrides: TierOverrides,
  tier: Tier,
  value: Tier,
): TierMappingSelection {
  const effective: TierMap = { ...resolveTierMap(currentProfile, currentOverrides), [tier]: value };
  const named = namedTierProfileForMap(effective);
  if (named !== null) {
    return { tierProfile: named, tierOverrides: {} };
  }
  return { tierProfile: "custom", tierOverrides: overridesForMap(effective) };
}

/** Re-keys payload tier models through a tier map: each profile tier gets its mapped tier's model. */
export function applyTierMap<Models extends Record<Tier, string | null>>(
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
