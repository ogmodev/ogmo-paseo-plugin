import type { Tier } from "./contract";

export interface ManagedProfileDefinition {
  id: string;
  tier: Tier;
  name: string;
  notes: string;
}

export const OPENCODE_PROVIDER = "opencode";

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
