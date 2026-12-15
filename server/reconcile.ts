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

/**
 * Looks up the effort (thinking option) ids a model accepts. An empty array means the model
 * has no effort setting; `undefined` means the model is not in the catalog, so nothing is known.
 */
export type ThinkingSupport = (model: string) => readonly string[] | undefined;

interface Retargeted<Profile> {
  profile: Profile;
  droppedThinkingOptionId?: string;
}

function retarget<Profile extends AgentProfileLike>(
  existing: Profile,
  model: string,
  thinkingSupport: ThinkingSupport | undefined,
): Retargeted<Profile> {
  if (existing.provider === OPENCODE_PROVIDER) {
    const next: AgentProfileLike = { ...existing, model };
    const effort = existing.thinkingOptionId;
    if (typeof effort === "string" && existing.model !== model) {
      // A kept effort the new model does not offer would fail or be ignored at launch,
      // so fall back to the model's default. Unknown models keep the user's choice.
      const supported = thinkingSupport?.(model);
      if (supported && !supported.includes(effort)) {
        delete next.thinkingOptionId;
        return { profile: next as Profile, droppedThinkingOptionId: effort };
      }
    }
    return { profile: next as Profile };
  }
  const next: AgentProfileLike = { ...existing, provider: OPENCODE_PROVIDER, model };
  for (const field of PROVIDER_SCOPED_FIELDS) {
    delete next[field];
  }
  return { profile: next as Profile };
}

/**
 * True when a sync would move an OpenCode profile that has an explicit effort to a new model,
 * which is the only case where the model catalog is needed.
 */
export function needsThinkingSupport(current: readonly AgentProfileLike[], tiers: TierModels): boolean {
  return MANAGED_PROFILES.some((definition) =>
    current.some(
      (profile) =>
        profile.id === definition.id &&
        profile.provider === OPENCODE_PROVIDER &&
        typeof profile.thinkingOptionId === "string" &&
        profile.model !== tiers[definition.tier],
    ),
  );
}

/**
 * Upserts the four managed profiles by id. A missing profile is appended with plugin
 * defaults and no mode, so it inherits the OpenCode provider's default mode. An existing
 * profile gets only its model rewritten, so a user's name, mode, thinking level, options,
 * and notes survive every run. The one exception: when the model changes and
 * `thinkingSupport` shows the new model does not offer the kept thinking level, that level
 * is dropped so the model's default applies. A profile moved to another provider returns to OpenCode
 * without that provider's settings. Every entry sharing a managed id is updated, so
 * duplicates cannot keep a stale model. Unmanaged profiles and the list order stay as
 * they are. A second run with the same tiers changes nothing.
 */
export function reconcileProfiles<Profile extends AgentProfileLike>(
  current: readonly Profile[],
  tiers: TierModels,
  thinkingSupport?: ThinkingSupport,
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
      const { profile, droppedThinkingOptionId } = retarget(existing, model, thinkingSupport);
      profiles[index] = profile;
      changes.push({
        id: definition.id,
        tier: definition.tier,
        action: "updated",
        from: existing.model ?? null,
        to: model,
        ...(droppedThinkingOptionId === undefined ? {} : { droppedThinkingOptionId }),
      });
    }
  }

  return { profiles, changes };
}
