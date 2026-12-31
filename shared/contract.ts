import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const PLANS = ["go", "go-plus", "go-teams"] as const;
export const WORKLOADS = ["general", "engineering", "fast"] as const;
export const TIERS = ["heavy", "balanced", "light", "free"] as const;
export const TIER_PROFILES = ["standard", "budget", "free", "custom"] as const;

export type Plan = (typeof PLANS)[number];
export type Workload = (typeof WORKLOADS)[number];
export type Tier = (typeof TIERS)[number];
export type TierProfile = (typeof TIER_PROFILES)[number];

/** Per-profile-tier OGMO tier overrides layered on top of a tier profile. */
export const tierOverridesSchema = z.object({
  heavy: z.enum(TIERS).optional(),
  balanced: z.enum(TIERS).optional(),
  light: z.enum(TIERS).optional(),
  free: z.enum(TIERS).optional(),
});

export type TierOverrides = z.output<typeof tierOverridesSchema>;

export const DEFAULT_PAYLOAD_URL =
  "https://ogmo.dev/ogmo/select.json";
export const DEFAULT_INTERVAL_HOURS = 4;
export const MIN_INTERVAL_HOURS = 1;
export const MAX_INTERVAL_HOURS = 168;

export const syncSettings = defineSettings({
  id: "sync",
  scope: "host",
  version: 1,
  schema: z.object({
    scheduleEnabled: z.boolean().default(true),
    plan: z.enum(PLANS).default("go"),
    workload: z.enum(WORKLOADS).default("general"),
    tierProfile: z.enum(TIER_PROFILES).default("standard"),
    tierOverrides: tierOverridesSchema.default({}),
    intervalHours: z
      .number()
      .int()
      .min(MIN_INTERVAL_HOURS)
      .max(MAX_INTERVAL_HOURS)
      .default(DEFAULT_INTERVAL_HOURS),
    payloadUrl: z
      .string()
      .url()
      .refine((value) => value.startsWith("https://"), "The payload URL must use HTTPS")
      .default(DEFAULT_PAYLOAD_URL),
  }),
});

export type SyncSettings = z.output<typeof syncSettings.schema>;

export const profileChangeSchema = z.object({
  id: z.string(),
  tier: z.enum(TIERS),
  action: z.enum(["created", "updated"]),
  from: z.string().nullable(),
  to: z.string(),
  droppedThinkingOptionId: z.string().optional(),
  notesChanged: z.boolean().optional(),
  seededAutoAccept: z.boolean().optional(),
  seededThinkingOptionId: z.string().optional(),
});

export type ProfileChange = z.infer<typeof profileChangeSchema>;

export const runResultSchema = z.object({
  at: z.string(),
  trigger: z.enum(["schedule", "settings", "manual", "startup"]),
  outcome: z.enum(["updated", "unchanged", "failed", "skipped"]),
  message: z.string(),
  plan: z.enum(PLANS),
  workload: z.enum(WORKLOADS),
  tierProfile: z.enum(TIER_PROFILES),
  tierOverrides: tierOverridesSchema,
  payloadGeneratedAt: z.string().nullable(),
  tiers: z.record(z.enum(TIERS), z.string().nullable()).nullable(),
  changes: z.array(profileChangeSchema),
});

export type RunResult = z.infer<typeof runResultSchema>;

export const syncStatusSchema = z.object({
  armed: z.boolean(),
  running: z.boolean(),
  scheduleEnabled: z.boolean(),
  nextRunAt: z.string().nullable(),
  lastRun: runResultSchema.nullable(),
});

export type SyncStatus = z.infer<typeof syncStatusSchema>;

// Paseo 0.23 gates plugin RPCs by daemon permission, defaulting to
// `daemon.manage`. Status is read-only, so any account that can read the
// daemon may view it; sync-now rewrites daemon config, so it stays owner-only.
export const statusRpc = defineRpc({
  name: "profiles.status",
  permissions: ["daemon.read"],
  input: z.object({}),
  output: syncStatusSchema,
});

export const syncNowRpc = defineRpc({
  name: "profiles.sync-now",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: syncStatusSchema,
});
