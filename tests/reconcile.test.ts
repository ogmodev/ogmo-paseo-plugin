import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileProfiles, type AgentProfileLike } from "../server/reconcile";
import type { TierModels } from "../server/payload";
import type { ProfileChange } from "../shared/contract";
import { MANAGED_PROFILES, OPENCODE_PROVIDER } from "../shared/profiles";
import { fixtureTiers, loadFixture } from "./fixture";

const TIERS = fixtureTiers(loadFixture(), "go", "general");

function managedById(profiles: readonly AgentProfileLike[], id: string): AgentProfileLike {
  const found = profiles.find((profile) => profile.id === id);
  if (!found) throw new Error(`no profile with id ${id}`);
  return found;
}

function changeById(changes: readonly ProfileChange[], id: string): ProfileChange {
  const found = changes.find((change) => change.id === id);
  if (!found) throw new Error(`no change for ${id}`);
  return found;
}

test("empty list creates the four managed profiles with plugin defaults and no modeId", () => {
  const { profiles, changes } = reconcileProfiles<AgentProfileLike>([], TIERS);
  assert.equal(profiles.length, MANAGED_PROFILES.length);
  assert.deepEqual(
    profiles.map((profile) => profile.id),
    MANAGED_PROFILES.map((definition) => definition.id),
  );
  for (const definition of MANAGED_PROFILES) {
    const profile = managedById(profiles, definition.id);
    assert.equal(profile.provider, OPENCODE_PROVIDER);
    assert.equal("modeId" in profile, false);
    assert.equal(profile.model, TIERS[definition.tier]);
    assert.equal(profile.name, definition.name);
    assert.equal(profile.notes, definition.notes);
  }
  assert.deepEqual(
    changes.map((change) => change.id),
    MANAGED_PROFILES.map((definition) => definition.id),
  );
  for (const change of changes) {
    assert.equal(change.action, "created");
    assert.equal(change.from, null);
    assert.equal(change.to, TIERS[change.tier]);
  }
});

test("notesByTier supplies creation notes and refreshes notes-only drift", () => {
  const generated = "Generated notes with plan, allocations, rates, and burn.";
  const created = reconcileProfiles<AgentProfileLike>([], TIERS, {
    notesByTier: { heavy: generated },
  });
  assert.equal(managedById(created.profiles, "opencode-go-heavy").notes, generated);
  assert.equal(
    managedById(created.profiles, "opencode-go-balanced").notes,
    MANAGED_PROFILES[1]?.notes,
  );

  const stale: AgentProfileLike = {
    id: "opencode-go-heavy",
    name: "My Heavy",
    provider: OPENCODE_PROVIDER,
    model: TIERS.heavy,
    modeId: "plan",
    notes: "stale notes",
  };
  const refreshed = reconcileProfiles<AgentProfileLike>([stale], TIERS, {
    notesByTier: { heavy: generated },
  });
  const heavy = managedById(refreshed.profiles, "opencode-go-heavy");
  assert.equal(heavy.notes, generated);
  assert.equal(heavy.name, "My Heavy");
  assert.equal(heavy.modeId, "plan");
  assert.equal(heavy.model, TIERS.heavy);
  const change = changeById(refreshed.changes, "opencode-go-heavy");
  assert.equal(change.action, "updated");
  assert.equal(change.notesChanged, true);
  assert.equal(change.from, TIERS.heavy);
  assert.equal(change.to, TIERS.heavy);

  const again = reconcileProfiles(refreshed.profiles, TIERS, {
    notesByTier: { heavy: generated },
  });
  assert.deepEqual(
    again.changes.filter((entry) => entry.id === "opencode-go-heavy"),
    [],
  );
});

const SEED_SUPPORT = (model: string): readonly string[] | undefined =>
  ({ [TIERS.heavy]: ["default", "low", "max"], [TIERS.free]: [] })[model];

test("seeding gives created profiles auto-accept and the highest thinking level", () => {
  const { profiles, changes } = reconcileProfiles<AgentProfileLike>([], TIERS, {
    thinkingSupport: SEED_SUPPORT,
    seedAutoAccept: true,
    seedHighestThinking: true,
  });
  const heavy = managedById(profiles, "opencode-go-heavy");
  assert.deepEqual(heavy.options, { auto_accept: true });
  assert.equal(heavy.thinkingOptionId, "max");
  assert.equal("modeId" in heavy, false);
  const heavyChange = changeById(changes, "opencode-go-heavy");
  assert.equal(heavyChange.seededAutoAccept, true);
  assert.equal(heavyChange.seededThinkingOptionId, "max");
  // A model with no levels seeds auto-accept only; an unknown model seeds no thinking.
  const free = managedById(profiles, "opencode-go-free");
  assert.deepEqual(free.options, { auto_accept: true });
  assert.equal("thinkingOptionId" in free, false);
  assert.equal("thinkingOptionId" in managedById(profiles, "opencode-go-balanced"), false);

  const again = reconcileProfiles(profiles, TIERS, {
    thinkingSupport: SEED_SUPPORT,
    seedAutoAccept: true,
    seedHighestThinking: true,
  });
  assert.deepEqual(again.changes, []);
  assert.deepEqual(again.profiles, profiles);
});

test("seeding fills unset auto-accept and thinking on existing profiles but never overwrites set ones", () => {
  const unset: AgentProfileLike = {
    id: "opencode-go-heavy",
    name: "Heavy",
    provider: OPENCODE_PROVIDER,
    model: TIERS.heavy,
    options: { temperature: 0.2 },
  };
  const filled = reconcileProfiles<AgentProfileLike>([unset], TIERS, {
    thinkingSupport: SEED_SUPPORT,
    seedAutoAccept: true,
    seedHighestThinking: true,
  });
  const filledHeavy = managedById(filled.profiles, "opencode-go-heavy");
  assert.deepEqual(filledHeavy.options, { temperature: 0.2, auto_accept: true });
  assert.equal(filledHeavy.thinkingOptionId, "max");
  const fillChange = changeById(filled.changes, "opencode-go-heavy");
  assert.equal(fillChange.action, "updated");
  assert.equal(fillChange.from, TIERS.heavy);
  assert.equal(fillChange.seededAutoAccept, true);
  assert.equal(fillChange.seededThinkingOptionId, "max");

  const preset: AgentProfileLike = {
    id: "opencode-go-heavy",
    name: "Heavy",
    provider: OPENCODE_PROVIDER,
    model: TIERS.heavy,
    modeId: "plan",
    thinkingOptionId: "low",
    options: { auto_accept: false },
  };
  const kept = reconcileProfiles<AgentProfileLike>([preset], TIERS, {
    thinkingSupport: SEED_SUPPORT,
    seedAutoAccept: true,
    seedHighestThinking: true,
  });
  const keptChanges = kept.changes.filter((change) => change.id === "opencode-go-heavy");
  assert.deepEqual(keptChanges, []);
  assert.equal(managedById(kept.profiles, "opencode-go-heavy").modeId, "plan");
  assert.equal(managedById(kept.profiles, "opencode-go-heavy").thinkingOptionId, "low");
  assert.deepEqual(managedById(kept.profiles, "opencode-go-heavy").options, {
    auto_accept: false,
  });
});

test("a dropped unsupported thinking level is reseeded with the new model's highest", () => {
  const stale: AgentProfileLike = {
    id: "opencode-go-heavy",
    name: "Heavy",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/old-heavy-model",
    thinkingOptionId: "max",
  };
  const support = (model: string): readonly string[] | undefined =>
    model === TIERS.heavy ? ["default", "low", "high"] : undefined;
  const { profiles, changes } = reconcileProfiles<AgentProfileLike>([stale], TIERS, {
    thinkingSupport: support,
    seedAutoAccept: true,
    seedHighestThinking: true,
  });
  const heavy = managedById(profiles, "opencode-go-heavy");
  assert.equal(heavy.thinkingOptionId, "high");
  assert.deepEqual(heavy.options, { auto_accept: true });
  const change = changeById(changes, "opencode-go-heavy");
  assert.equal(change.droppedThinkingOptionId, "max");
  assert.equal(change.seededThinkingOptionId, "high");
  assert.equal(change.seededAutoAccept, true);
});

test("a profile moved back from another provider reseeds auto-accept and thinking", () => {
  const moved: AgentProfileLike = {
    id: "opencode-go-balanced",
    name: "Balanced",
    provider: "anthropic",
    model: "claude-old",
    modeId: "claude-mode",
    thinkingOptionId: "max",
    options: { temperature: 0.7 },
  };
  const support = (model: string): readonly string[] | undefined =>
    model === TIERS.balanced ? ["default", "medium", "high"] : undefined;
  const { profiles } = reconcileProfiles<AgentProfileLike>([moved], TIERS, {
    thinkingSupport: support,
    seedAutoAccept: true,
    seedHighestThinking: true,
  });
  const balanced = managedById(profiles, "opencode-go-balanced");
  assert.equal(balanced.provider, OPENCODE_PROVIDER);
  assert.equal("modeId" in balanced, false);
  assert.deepEqual(balanced.options, { auto_accept: true });
  assert.equal(balanced.thinkingOptionId, "high");
});

test("a second run on the output changes nothing (idempotence)", () => {
  const first = reconcileProfiles<AgentProfileLike>([], TIERS);
  const second = reconcileProfiles(first.profiles, TIERS);
  assert.deepEqual(second.changes, []);
  assert.deepEqual(second.profiles, first.profiles);
});

test("user-customized fields survive an opencode update; only the model changes", () => {
  const customized: AgentProfileLike = {
    id: "opencode-go-heavy",
    name: "My Heavy",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/old-heavy-model",
    modeId: "plan",
    thinkingOptionId: "high",
    options: { temperature: 0.2 },
    notes: "do not touch",
  };
  const { profiles, changes } = reconcileProfiles([customized], TIERS);
  const heavy = managedById(profiles, "opencode-go-heavy");
  assert.equal(heavy.name, "My Heavy");
  assert.equal(heavy.modeId, "plan");
  assert.equal(heavy.thinkingOptionId, "high");
  assert.deepEqual(heavy.options, { temperature: 0.2 });
  assert.equal(heavy.notes, "do not touch");
  assert.equal(heavy.provider, OPENCODE_PROVIDER);
  assert.equal(heavy.model, TIERS.heavy);
  assert.deepEqual(heavy, { ...customized, provider: OPENCODE_PROVIDER, model: TIERS.heavy });

  const heavyChange = changeById(changes, "opencode-go-heavy");
  assert.equal(heavyChange.action, "updated");
  assert.equal(heavyChange.from, "opencode-go/old-heavy-model");
  assert.equal(heavyChange.to, TIERS.heavy);
  assert.equal(changes.length, MANAGED_PROFILES.length);
});

test("a profile moved back to opencode loses provider-scoped settings but keeps the rest", () => {
  const moved: AgentProfileLike = {
    id: "opencode-go-balanced",
    name: "My Balanced",
    provider: "anthropic",
    model: "claude-old",
    modeId: "claude-mode",
    thinkingOptionId: "max",
    options: { temperature: 0.7 },
    featureValues: { someFlag: true },
    notes: "keep me",
    customKey: "keep-me-too",
  };
  const { profiles, changes } = reconcileProfiles([moved], TIERS);
  const balanced = managedById(profiles, "opencode-go-balanced");
  assert.equal(balanced.provider, OPENCODE_PROVIDER);
  assert.equal(balanced.model, TIERS.balanced);
  assert.equal(balanced.name, "My Balanced");
  assert.equal(balanced.notes, "keep me");
  assert.equal(balanced.customKey, "keep-me-too");
  for (const field of ["modeId", "thinkingOptionId", "options", "featureValues"]) {
    assert.equal(field in balanced, false, `${field} should be removed`);
  }
  assert.deepEqual(balanced, {
    id: "opencode-go-balanced",
    name: "My Balanced",
    provider: OPENCODE_PROVIDER,
    model: TIERS.balanced,
    notes: "keep me",
    customKey: "keep-me-too",
  });

  const change = changeById(changes, "opencode-go-balanced");
  assert.equal(change.action, "updated");
  assert.equal(change.from, "claude-old");
  assert.equal(change.to, TIERS.balanced);
});

test("unmanaged profiles are untouched and order is preserved", () => {
  const beforeA: AgentProfileLike = {
    id: "mine-a",
    name: "Mine A",
    provider: "anthropic",
    model: "claude-x",
    modeId: "build",
    notes: "keep",
  };
  const staleHeavy: AgentProfileLike = {
    id: "opencode-go-heavy",
    name: "OpenCode Go Heavy",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/stale",
    modeId: "build",
  };
  const beforeB: AgentProfileLike = {
    id: "mine-b",
    name: "Mine B",
    provider: "opencode",
    model: "gpt-x",
  };
  const { profiles, changes } = reconcileProfiles([beforeA, staleHeavy, beforeB], TIERS);

  assert.deepEqual(
    profiles.slice(0, 3).map((profile) => profile.id),
    ["mine-a", "opencode-go-heavy", "mine-b"],
  );
  assert.strictEqual(profiles[0], beforeA);
  assert.strictEqual(profiles[2], beforeB);
  assert.deepEqual(profiles[0], beforeA);
  assert.deepEqual(profiles[2], beforeB);
  assert.equal(managedById(profiles, "opencode-go-heavy").model, TIERS.heavy);
  assert.equal(profiles.length, 6);
  assert.equal(changeById(changes, "opencode-go-heavy").action, "updated");
  assert.equal(
    changes.filter((change) => change.id === "mine-a" || change.id === "mine-b").length,
    0,
  );
});

test("matching model but provider != opencode is updated and loses its modeId", () => {
  const current: AgentProfileLike[] = MANAGED_PROFILES.map((definition) => ({
    id: definition.id,
    name: definition.name,
    provider: definition.id === "opencode-go-heavy" ? "anthropic" : OPENCODE_PROVIDER,
    model: TIERS[definition.tier],
    modeId: "build",
    notes: definition.notes,
  }));
  const { profiles, changes } = reconcileProfiles(current, TIERS);
  assert.equal(changes.length, 1);
  const change = changes[0] as ProfileChange;
  assert.equal(change.id, "opencode-go-heavy");
  assert.equal(change.action, "updated");
  assert.equal(change.from, TIERS.heavy);
  assert.equal(change.to, TIERS.heavy);
  const heavy = managedById(profiles, "opencode-go-heavy");
  assert.equal(heavy.provider, OPENCODE_PROVIDER);
  assert.equal(heavy.model, TIERS.heavy);
  assert.equal("modeId" in heavy, false);
  assert.equal(managedById(profiles, "opencode-go-balanced").modeId, "build");
});

test("a managed profile without a model is updated from null", () => {
  const noModel: AgentProfileLike = {
    id: "opencode-go-light",
    name: "Light",
    provider: OPENCODE_PROVIDER,
    modeId: "build",
  };
  const { profiles, changes } = reconcileProfiles([noModel], TIERS);
  const lightChange = changeById(changes, "opencode-go-light");
  assert.equal(lightChange.action, "updated");
  assert.equal(lightChange.from, null);
  assert.equal(lightChange.to, TIERS.light);
  assert.equal(managedById(profiles, "opencode-go-light").model, TIERS.light);
});

test("duplicate entries sharing a managed id are all updated", () => {
  const first: AgentProfileLike = {
    id: "opencode-go-heavy",
    name: "Heavy One",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/stale-one",
  };
  const second: AgentProfileLike = {
    id: "opencode-go-heavy",
    name: "Heavy Two",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/stale-two",
  };
  const { profiles, changes } = reconcileProfiles([first, second], TIERS);

  const heavies = profiles.filter((profile) => profile.id === "opencode-go-heavy");
  assert.equal(heavies.length, 2);
  assert.deepEqual(
    heavies.map((profile) => profile.name),
    ["Heavy One", "Heavy Two"],
  );
  for (const heavy of heavies) {
    assert.equal(heavy.model, TIERS.heavy);
  }

  const heavyChanges = changes.filter((change) => change.id === "opencode-go-heavy");
  assert.equal(heavyChanges.length, 2);
  assert.deepEqual(
    heavyChanges.map((change) => change.from),
    ["opencode-go/stale-one", "opencode-go/stale-two"],
  );
  assert.ok(heavyChanges.every((change) => change.action === "updated" && change.to === TIERS.heavy));
  assert.equal(changes.length, 5);

  const again = reconcileProfiles(profiles, TIERS);
  assert.deepEqual(again.changes, []);
  assert.deepEqual(again.profiles, profiles);
});

test("null tier skips creation and leaves existing profiles untouched", () => {
  const tiersWithNoFree: TierModels = { ...TIERS, free: null };

  const created = reconcileProfiles<AgentProfileLike>([], tiersWithNoFree);
  assert.deepEqual(
    created.profiles.map((profile) => profile.id),
    ["opencode-go-heavy", "opencode-go-balanced", "opencode-go-light"],
  );
  assert.equal(
    created.changes.some((change) => change.id === "opencode-go-free"),
    false,
  );

  const existingFree: AgentProfileLike = {
    id: "opencode-go-free",
    name: "My Free",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/old-free",
    notes: "keep me",
  };
  const kept = reconcileProfiles<AgentProfileLike>([existingFree], tiersWithNoFree, {
    notesByTier: { heavy: "fresh heavy notes" },
  });
  assert.deepEqual(managedById(kept.profiles, "opencode-go-free"), existingFree);
  assert.equal(
    kept.changes.some((change) => change.id === "opencode-go-free"),
    false,
  );
});

test("null mapped tiers skip all affected profiles (e.g. budget mapping light to empty free)", () => {
  const budgetNoFree: TierModels = {
    heavy: TIERS.balanced,
    balanced: TIERS.light,
    light: null,
    free: null,
  };
  const existingLight: AgentProfileLike = {
    id: "opencode-go-light",
    name: "My Light",
    provider: OPENCODE_PROVIDER,
    model: "opencode-go/kept-light",
    notes: "keep me",
  };
  const { profiles, changes } = reconcileProfiles<AgentProfileLike>([existingLight], budgetNoFree);
  assert.deepEqual(managedById(profiles, "opencode-go-light"), existingLight);
  assert.equal(profiles.some((profile) => profile.id === "opencode-go-free"), false);
  assert.deepEqual(
    changes.map((change) => change.id),
    ["opencode-go-heavy", "opencode-go-balanced"],
  );
});
