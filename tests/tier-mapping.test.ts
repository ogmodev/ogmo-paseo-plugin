import { test } from "node:test";
import assert from "node:assert/strict";
import { syncSettings } from "../shared/contract";
import {
  applyTierMap,
  resolveTierMap,
  selectTierOverride,
  selectTierProfile,
} from "../shared/profiles";

const MODELS = {
  heavy: "opencode-go/heavy-model",
  balanced: "opencode-go/balanced-model",
  light: "opencode-go/light-model",
  free: "opencode-go/free-model",
};

test("standard is the identity mapping (the published default)", () => {
  assert.deepEqual(resolveTierMap("standard"), {
    heavy: "heavy",
    balanced: "balanced",
    light: "light",
    free: "free",
  });
  assert.deepEqual(applyTierMap(MODELS, resolveTierMap("standard")), MODELS);
});

test("budget ratchets every tier one down, clamped at free", () => {
  assert.deepEqual(resolveTierMap("budget"), {
    heavy: "balanced",
    balanced: "light",
    light: "free",
    free: "free",
  });
  assert.deepEqual(applyTierMap(MODELS, resolveTierMap("budget")), {
    heavy: MODELS.balanced,
    balanced: MODELS.light,
    light: MODELS.free,
    free: MODELS.free,
  });
});

test("free puts every profile on the free tier", () => {
  assert.deepEqual(applyTierMap(MODELS, resolveTierMap("free")), {
    heavy: MODELS.free,
    balanced: MODELS.free,
    light: MODELS.free,
    free: MODELS.free,
  });
});

test("per-tier overrides win over the selected profile", () => {
  const map = resolveTierMap("budget", { heavy: "heavy", light: "balanced" });
  assert.deepEqual(map, {
    heavy: "heavy",
    balanced: "light",
    light: "balanced",
    free: "free",
  });
});

test("an undefined override leaves the profile mapping in place", () => {
  const map = resolveTierMap("budget", { heavy: undefined });
  assert.equal(map.heavy, "balanced");
});

test("stored settings without tier mapping keys take the standard defaults", () => {
  const parsed = syncSettings.schema.parse({});
  assert.equal(parsed.tierProfile, "standard");
  assert.deepEqual(parsed.tierOverrides, {});
});

test("settings accept a budget profile with per-tier overrides", () => {
  const parsed = syncSettings.schema.parse({
    tierProfile: "budget",
    tierOverrides: { heavy: "heavy" },
  });
  assert.equal(parsed.tierProfile, "budget");
  assert.deepEqual(parsed.tierOverrides, { heavy: "heavy" });
});

test("custom resolves overrides against the identity mapping", () => {
  assert.deepEqual(resolveTierMap("custom", { heavy: "free", light: "balanced" }), {
    heavy: "free",
    balanced: "balanced",
    light: "balanced",
    free: "free",
  });
  assert.deepEqual(resolveTierMap("custom"), resolveTierMap("standard"));
});

test("choosing a named profile replaces the per-tier picks beneath it", () => {
  const selection = selectTierProfile("budget", { heavy: "heavy", light: "balanced" }, "standard");
  assert.deepEqual(selection, { tierProfile: "standard", tierOverrides: {} });
  assert.deepEqual(
    resolveTierMap(selection.tierProfile, selection.tierOverrides),
    resolveTierMap("standard"),
  );
});

test("choosing custom preserves the current effective map", () => {
  const selection = selectTierProfile("budget", { heavy: "heavy" }, "custom");
  assert.equal(selection.tierProfile, "custom");
  assert.deepEqual(
    resolveTierMap(selection.tierProfile, selection.tierOverrides),
    resolveTierMap("budget", { heavy: "heavy" }),
  );
});

test("a per-tier pick differing from the profile activates custom and preserves the rest", () => {
  const selection = selectTierOverride("budget", {}, "light", "heavy");
  assert.deepEqual(selection, {
    tierProfile: "custom",
    tierOverrides: { heavy: "balanced", balanced: "light", light: "heavy" },
  });
  assert.deepEqual(resolveTierMap(selection.tierProfile, selection.tierOverrides), {
    heavy: "balanced",
    balanced: "light",
    light: "heavy",
    free: "free",
  });
});

test("a per-tier pick matching the profile's own tier keeps the named profile", () => {
  assert.deepEqual(selectTierOverride("budget", {}, "heavy", "balanced"), {
    tierProfile: "budget",
    tierOverrides: {},
  });
});

test("picking back onto a named preset re-selects it and drops the overrides", () => {
  const custom = selectTierOverride("standard", {}, "heavy", "balanced");
  assert.equal(custom.tierProfile, "custom");
  assert.deepEqual(
    selectTierOverride(custom.tierProfile, custom.tierOverrides, "heavy", "heavy"),
    { tierProfile: "standard", tierOverrides: {} },
  );
});

test("settings accept a custom profile", () => {
  const parsed = syncSettings.schema.parse({
    tierProfile: "custom",
    tierOverrides: { heavy: "free" },
  });
  assert.equal(parsed.tierProfile, "custom");
  assert.deepEqual(parsed.tierOverrides, { heavy: "free" });
});

test("settings reject an unknown tier profile and an unknown override tier", () => {
  assert.equal(syncSettings.schema.safeParse({ tierProfile: "premium" }).success, false);
  assert.equal(
    syncSettings.schema.safeParse({ tierOverrides: { heavy: "premium" } }).success,
    false,
  );
});
