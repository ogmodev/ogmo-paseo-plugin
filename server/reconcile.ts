import type { ProfileChange } from "../shared/contract";
import { MANAGED_PROFILES, OPENCODE_PROVIDER } from "../shared/profiles";
import type { TierModels } from "./payload";

/** The fields this plugin reads from a daemon agent profile. Other fields pass through untouched. */
export interface AgentProfileLike {
  id: string;
  name: string;
  provider: string;
  model?: string;
  [key: string]: unknown;
}

export interface Reconciliation<Profile extends AgentProfileLike> {
  profiles: Profile[];
  changes: ProfileChange[];
}

// Settings that belong to one provider. They are dropped when a managed profile is moved
// back to OpenCode, because another provider's mode or options would fail an agent launch.
const PROVIDER_SCOPED_FIELDS = ["modeId", "thinkingOptionId", "options", "featureValues"] as const;

function retarget<Profile extends AgentProfileLike>(existing: Profile, model: string): Profile {
  if (existing.provider === OPENCODE_PROVIDER) {
    return { ...existing, model };
  }
  const next: AgentProfileLike = { ...existing, provider: OPENCODE_PROVIDER, model };
  for (const field of PROVIDER_SCOPED_FIELDS) {
    delete next[field];
  }
  return next as Profile;
}

/**
 * Upserts the four managed profiles by id. A missing profile is appended with plugin
 * defaults and no mode, so it inherits the OpenCode provider's default mode. An existing
 * profile gets only its model rewritten, so a user's name, mode, thinking level, options,
 * and notes survive every run; a profile moved to another provider returns to OpenCode
 * without that provider's settings. Every entry sharing a managed id is updated, so
 * duplicates cannot keep a stale model. Unmanaged profiles and the list order stay as
 * they are. A second run with the same tiers changes nothing.
 */
export function reconcileProfiles<Profile extends AgentProfileLike>(
  current: readonly Profile[],
  tiers: TierModels,
): Reconciliation<Profile> {
  const profiles = [...current];
  const changes: ProfileChange[] = [];

  for (const definition of MANAGED_PROFILES) {
    const model = tiers[definition.tier];
    const indexes = profiles.flatMap((profile, index) => (profile.id === definition.id ? [index] : []));

    if (indexes.length === 0) {
      const created: AgentProfileLike = {
        id: definition.id,
        name: definition.name,
        provider: OPENCODE_PROVIDER,
        model,
        notes: definition.notes,
      };
      profiles.push(created as Profile);
      changes.push({ id: definition.id, tier: definition.tier, action: "created", from: null, to: model });
      continue;
    }

    for (const index of indexes) {
      const existing = profiles[index];
      if (existing.model === model && existing.provider === OPENCODE_PROVIDER) {
        continue;
      }
      profiles[index] = retarget(existing, model);
      changes.push({
        id: definition.id,
        tier: definition.tier,
        action: "updated",
        from: existing.model ?? null,
        to: model,
      });
    }
  }

  return { profiles, changes };
}
