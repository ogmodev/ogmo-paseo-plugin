import { test } from "node:test";
import assert from "node:assert/strict";
import { MANAGED_PROFILES, buildProfileNotes } from "../shared/profiles";

const heavy = MANAGED_PROFILES[0] as (typeof MANAGED_PROFILES)[number];
const ADVICE =
  "Before delegating work to this profile, consider whether the quota burn is worth it for the task; prefer the lowest tier that can do the work adequately.";

test("paid model notes carry plan, per-window allocations, rates, and burn", () => {
  const notes = buildProfileNotes(heavy, {
    plan: "go",
    effectiveTier: "heavy",
    model: "opencode-go/minimax-m4",
    stats: {
      monthlyAllowance: 15,
      turnCostUsd: 0.003797,
      quotaBurnPct: 25.32,
      requestsPer5h: 790,
      requestsPerMonth: 3950,
    },
  });
  assert.equal(
    notes,
    [
      heavy.notes,
      "On the Go plan, this profile carries opencode-go/minimax-m4, the heavy tier model.",
      "Dollar allocation on Go: $3.00 per 5-hour session window (20% of monthly), $7.50 per week (50%), $15.00 per month.",
      "Request rates: about 790 requests per 5 hours, about 3950 requests per month.",
      "Burn: about $0.0038 per request, 25.32% of the monthly allowance per 1,000 requests.",
      ADVICE,
    ].join(" "),
  );
});

test("a carried free-tier model under budget quotes no allowance and zero burn", () => {
  const notes = buildProfileNotes(heavy, {
    plan: "go-plus",
    effectiveTier: "balanced",
    model: "opencode-go/muse-ember-1.1-free",
    stats: {
      monthlyAllowance: null,
      turnCostUsd: 0,
      quotaBurnPct: 0,
      requestsPer5h: "unlimited",
      requestsPerMonth: "unlimited",
    },
  });
  assert.equal(
    notes,
    [
      heavy.notes,
      "On the Go Plus plan, this profile carries opencode-go/muse-ember-1.1-free, the balanced tier model.",
      "No dollar allowance on Go Plus for this model.",
      "Request rates: unlimited requests per 5 hours, unlimited requests per month.",
      "Burn: $0 per request, 0.00% of the monthly allowance per 1,000 requests.",
      ADVICE,
    ].join(" "),
  );
});

test("without published stats the notes still name the plan and advise on burn", () => {
  const notes = buildProfileNotes(heavy, {
    plan: "go-teams",
    effectiveTier: "heavy",
    model: "opencode-go/minimax-m4",
    stats: null,
  });
  assert.equal(
    notes,
    [
      heavy.notes,
      "On the Go Teams plan, this profile carries opencode-go/minimax-m4, the heavy tier model.",
      ADVICE,
    ].join(" "),
  );
});

test("an unlimited allowance is stated as such", () => {
  const notes = buildProfileNotes(heavy, {
    plan: "go",
    effectiveTier: "heavy",
    model: "opencode-go/minimax-m4",
    stats: {
      monthlyAllowance: "unlimited",
      turnCostUsd: null,
      quotaBurnPct: null,
      requestsPer5h: null,
      requestsPerMonth: null,
    },
  });
  assert.match(notes, /Dollar allocation on Go: unlimited\./);
  assert.match(notes, /worth it/);
  assert.doesNotMatch(notes, /Request rates:/);
  assert.doesNotMatch(notes, /Burn:/);
});
