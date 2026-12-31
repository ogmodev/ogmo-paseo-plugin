import type { ProfileChange, Tier } from "../shared/contract";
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
      // so drop it (seeding may then supply the highest level the new model offers).
      // Unknown models keep the user's choice.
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
 * True when a sync needs the model catalog for thinking levels: either an explicit
 * effort must be checked against a new model, or a profile without an effort (or
 * one about to be created, or moved back from another provider, which drops its
 * effort) needs the highest available level seeded.
 */
export function needsThinkingSupport(current: readonly AgentProfileLike[], tiers: TierModels): boolean {
  return MANAGED_PROFILES.some((definition) => {
    const model = tiers[definition.tier];
    if (model === null) return false;
    const matches = current.filter((profile) => profile.id === definition.id);
    if (matches.length === 0) return true;
    return matches.some(
      (profile) =>
        typeof profile.thinkingOptionId !== "string" ||
        profile.provider !== OPENCODE_PROVIDER ||
        profile.model !== model,
    );
  });
}

/**
 * The highest effort level a model offers: thinking options come back in
 * ascending order, so the last one is the highest. `undefined` when the model
 * is unknown to the catalog or offers no levels.
 */
function highestThinking(
  thinkingSupport: ThinkingSupport | undefined,
  model: string,
): string | undefined {
  const levels = thinkingSupport?.(model);
  return levels && levels.length > 0 ? levels[levels.length - 1] : undefined;
}

/** The profile's provider options as a record; anything else counts as no options set. */
function profileOptions(profile: AgentProfileLike): Record<string, unknown> {
  const options = profile.options;
  return options !== null && typeof options === "object" && !Array.isArray(options)
    ? (options as Record<string, unknown>)
    : {};
}

/** True when the profile explicitly sets the auto-accept toggle, on or off. */
function autoAcceptIsSet(profile: AgentProfileLike): boolean {
  return typeof profileOptions(profile).auto_accept === "boolean";
}

export interface ReconcileOptions {
  thinkingSupport?: ThinkingSupport;
  /**
   * Managed notes per profile tier. When supplied for a tier, the profile's
   * notes are rewritten to match (a notes-only drift still counts as a
   * change), so plan, model, and quota figures in the notes never go stale.
   * Tiers without notes keep whatever notes the profile already has.
   */
  notesByTier?: Partial<Record<Tier, string>>;
  /**
   * When true, managed profiles that do not set the auto-accept permission
   * toggle (`options.auto_accept`) are seeded with it on: new profiles, and
   * existing profiles whose toggle is unset or was dropped by retargeting.
   * An explicit setting — on or off — is never overwritten.
   */
  seedAutoAccept?: boolean;
  /**
   * When true, managed profiles that do not set a thinking level are seeded
   * with the highest level their model offers (needs `thinkingSupport`).
   * A level the profile already sets is never overwritten, except that a
   * level dropped because the new model does not offer it is replaced by
   * the highest level the new model offers.
   */
  seedHighestThinking?: boolean;
}

/**
 * Upserts the four managed profiles by id. A missing profile is appended with plugin
 * defaults, seeded with auto-accept and the highest thinking level when those
 * options are supplied. An existing profile gets its model rewritten, so a user's
 * name, mode, thinking level, and options survive every run; seeding only fills
 * auto-accept/thinking fields the profile does not set, never overwriting a set value.
 * The one exception: when the model changes and `thinkingSupport` shows the new
 * model does not offer the kept thinking level, that level is dropped (and the
 * highest level the new model offers is seeded in its place when seeding is on).
 * A profile moved to another provider returns to OpenCode without that provider's
 * settings, then reseeds. Notes are managed when `notesByTier` supplies
 * them; otherwise they survive untouched. Every entry sharing a managed id is updated, so
 * duplicates cannot keep a stale model. Unmanaged profiles and the list order stay as
 * they are. A second run with the same tiers (and notes and seeds) changes nothing.
 */
export function reconcileProfiles<Profile extends AgentProfileLike>(
  current: readonly Profile[],
  tiers: TierModels,
  options: ReconcileOptions = {},
): Reconciliation<Profile> {
  const profiles = [...current];
  const changes: ProfileChange[] = [];
  const { thinkingSupport, notesByTier, seedAutoAccept, seedHighestThinking } = options;

  for (const definition of MANAGED_PROFILES) {
    const model = tiers[definition.tier];
    if (model === null) {
      continue;
    }
    const notes = notesByTier?.[definition.tier];
    const seededThinking = seedHighestThinking
      ? highestThinking(thinkingSupport, model)
      : undefined;
    const indexes = profiles.flatMap((profile, index) => (profile.id === definition.id ? [index] : []));

    if (indexes.length === 0) {
      const created: AgentProfileLike = {
        id: definition.id,
        name: definition.name,
        provider: OPENCODE_PROVIDER,
        model,
        notes: notes ?? definition.notes,
        ...(seedAutoAccept ? { options: { auto_accept: true } } : {}),
        ...(seededThinking === undefined ? {} : { thinkingOptionId: seededThinking }),
      };
      profiles.push(created as Profile);
      changes.push({
        id: definition.id,
        tier: definition.tier,
        action: "created",
        from: null,
        to: model,
        ...(seedAutoAccept ? { seededAutoAccept: true } : {}),
        ...(seededThinking === undefined ? {} : { seededThinkingOptionId: seededThinking }),
      });
      continue;
    }

    for (const index of indexes) {
      const existing = profiles[index];
      const retargetNeeded = existing.model !== model || existing.provider !== OPENCODE_PROVIDER;
      const notesChanged = notes !== undefined && existing.notes !== notes;
      let profile: Profile = existing;
      let droppedThinkingOptionId: string | undefined;
      if (retargetNeeded) {
        ({ profile, droppedThinkingOptionId } = retarget(existing, model, thinkingSupport));
      }
      if (notesChanged) {
        profile = { ...profile, notes } as Profile;
      }
      // Seeding runs on the post-retarget profile and only fills fields still
      // unset, so a dropped toggle or level is reseeded but a set value is kept.
      let seededAutoAcceptApplied = false;
      if (seedAutoAccept && !autoAcceptIsSet(profile)) {
        profile = { ...profile, options: { ...profileOptions(profile), auto_accept: true } } as Profile;
        seededAutoAcceptApplied = true;
      }
      let seededThinkingApplied: string | undefined;
      if (
        seededThinking !== undefined &&
        typeof profile.thinkingOptionId !== "string"
      ) {
        profile = { ...profile, thinkingOptionId: seededThinking } as Profile;
        seededThinkingApplied = seededThinking;
      }
      if (!retargetNeeded && !notesChanged && !seededAutoAcceptApplied && !seededThinkingApplied) {
        continue;
      }
      profiles[index] = profile;
      changes.push({
        id: definition.id,
        tier: definition.tier,
        action: "updated",
        from: existing.model ?? null,
        to: model,
        ...(droppedThinkingOptionId === undefined ? {} : { droppedThinkingOptionId }),
        ...(notesChanged ? { notesChanged: true } : {}),
        ...(seededAutoAcceptApplied ? { seededAutoAccept: true } : {}),
        ...(seededThinkingApplied === undefined
          ? {}
          : { seededThinkingOptionId: seededThinkingApplied }),
      });
    }
  }

  return { profiles, changes };
}
