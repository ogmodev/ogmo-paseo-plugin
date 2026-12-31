import { z } from "zod";
import { TIERS, type Plan, type Tier, type Workload } from "../shared/contract";
import type { TierStats } from "../shared/profiles";

export const SUPPORTED_SCHEMA_VERSION = 1;
// Sync now awaits the whole run inside a client RPC that times out after 60 seconds, so
// the fetch must finish well inside that budget.
const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;
const MAX_PAYLOAD_BYTES = 5 * 1024 * 1024;

// An OpenCode Go model id: the "opencode-go/" provider prefix and a slug of letters,
// digits, dots, underscores, and hyphens. Anything else is refused before it reaches
// the daemon config.
const MODEL_ID_PATTERN = /^opencode-go\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

const modelIdSchema = z.string().regex(MODEL_ID_PATTERN, "not an opencode-go/<model> id");

// The optimizer publishes "" when no free-tier model is available. Accept "" and
// null as unavailable (normalized to null) while still rejecting invalid model ids.
const optionalFreeModelIdSchema = z
  .union([modelIdSchema, z.literal(""), z.null()])
  .transform((value) => (value ? value : null));

const tiersSchema = z.object({
  heavy: modelIdSchema,
  balanced: modelIdSchema,
  light: modelIdSchema,
  free: optionalFreeModelIdSchema,
});

const selectionSchema = z.object({
  tiers: tiersSchema,
  generated_at: z.string().optional(),
  // Explanations enrich profile notes only, so they stay unparsed here and
  // are read leniently per tier below; a payload without them still syncs.
  explanations: z.unknown().optional(),
});

const tierExplanationSchema = z.object({
  monthly_allowance: z.union([z.number(), z.literal("unlimited"), z.null()]).optional(),
  turn_cost_usd: z.number().nullable().optional(),
  quota_burn_pct: z.number().nullable().optional(),
  requests_per_5h: z.union([z.number(), z.literal("unlimited"), z.null()]).optional(),
  requests_per_month: z.union([z.number(), z.literal("unlimited"), z.null()]).optional(),
});

function parseTierStats(raw: unknown): TierStats | null {
  const parsed = tierExplanationSchema.safeParse(raw);
  if (!parsed.success) return null;
  return {
    monthlyAllowance: parsed.data.monthly_allowance ?? null,
    turnCostUsd: parsed.data.turn_cost_usd ?? null,
    quotaBurnPct: parsed.data.quota_burn_pct ?? null,
    requestsPer5h: parsed.data.requests_per_5h ?? null,
    requestsPerMonth: parsed.data.requests_per_month ?? null,
  };
}

const planSchema = z.object({
  tiers: z.unknown().optional(),
  generated_at: z.string().optional(),
  profiles: z.record(z.string(), z.unknown()).optional(),
});

const payloadSchema = z.object({
  schema_version: z.number(),
  generated_at: z.string().optional(),
  plans: z.record(z.string(), z.unknown()),
});

export type TierModels = Record<Tier, string | null>;

export interface Selection {
  tiers: TierModels;
  generatedAt: string | null;
  /** Per-tier model economics from `explanations`; `null` where the payload publishes none. */
  stats: Record<Tier, TierStats | null>;
}

export class PayloadError extends Error {
  override name = "PayloadError";
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

/**
 * Picks the four tier models for one plan and workload out of a parsed `select.json`.
 * The optimizer publishes `plans.<plan>.profiles.<workload>.tiers`; the plan's own
 * `tiers` are its `general` workload, so they are the fallback only for `general`.
 */
export function selectTiers(raw: unknown, plan: Plan, workload: Workload): Selection {
  const payload = payloadSchema.safeParse(raw);
  if (!payload.success) {
    throw new PayloadError(`Payload is not an optimizer select.json: ${describeIssues(payload.error)}`);
  }
  if (payload.data.schema_version !== SUPPORTED_SCHEMA_VERSION) {
    throw new PayloadError(
      `Unsupported payload schema_version ${payload.data.schema_version}; this plugin reads version ${SUPPORTED_SCHEMA_VERSION}`,
    );
  }

  const planEntry = payload.data.plans[plan];
  if (planEntry === undefined) {
    const available = Object.keys(payload.data.plans).join(", ") || "none";
    throw new PayloadError(`Plan "${plan}" is not in the payload (available: ${available})`);
  }
  const parsedPlan = planSchema.safeParse(planEntry);
  if (!parsedPlan.success) {
    throw new PayloadError(`Plan "${plan}" is malformed: ${describeIssues(parsedPlan.error)}`);
  }

  const workloadEntry = parsedPlan.data.profiles?.[workload];
  let selection: z.infer<typeof selectionSchema>;
  if (workloadEntry !== undefined) {
    const parsedWorkload = selectionSchema.safeParse(workloadEntry);
    if (!parsedWorkload.success) {
      throw new PayloadError(
        `Workload "${workload}" of plan "${plan}" is malformed: ${describeIssues(parsedWorkload.error)}`,
      );
    }
    selection = parsedWorkload.data;
  } else if (workload === "general") {
    const parsedGeneral = selectionSchema.safeParse(parsedPlan.data);
    if (!parsedGeneral.success) {
      throw new PayloadError(`Plan "${plan}" is malformed: ${describeIssues(parsedGeneral.error)}`);
    }
    selection = parsedGeneral.data;
  } else {
    throw new PayloadError(`Workload "${workload}" is not published for plan "${plan}"`);
  }

  const tiers = Object.fromEntries(TIERS.map((tier) => [tier, selection.tiers[tier]])) as TierModels;
  const explanations =
    selection.explanations !== null &&
    typeof selection.explanations === "object" &&
    !Array.isArray(selection.explanations)
      ? (selection.explanations as Record<string, unknown>)
      : {};
  const stats = Object.fromEntries(
    TIERS.map((tier) => [tier, parseTierStats(explanations[tier])]),
  ) as Record<Tier, TierStats | null>;
  return {
    tiers,
    generatedAt: selection.generated_at ?? payload.data.generated_at ?? null,
    stats,
  };
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw new PayloadError(`Payload is ${declared} bytes; the limit is ${maxBytes}`);
  }
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new PayloadError(`Payload exceeds the ${maxBytes}-byte limit`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface FetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

// Redirects are followed by hand so that a hop to plain HTTP is refused before any
// request leaves the machine unencrypted.
async function fetchFollowingHttpsRedirects(
  fetchImpl: typeof fetch,
  url: string,
  signal: RequestInit["signal"],
): Promise<Response> {
  let target = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(target, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal,
    });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null) {
      return response;
    }
    await response.body?.cancel();
    target = new URL(location, target).toString();
    if (!target.startsWith("https://")) {
      throw new PayloadError("The payload URL redirected to a non-HTTPS location");
    }
  }
  throw new PayloadError(`The payload URL redirected more than ${MAX_REDIRECTS} times`);
}

export async function fetchPayload(url: string, options: FetchOptions = {}): Promise<unknown> {
  if (!url.startsWith("https://")) {
    throw new PayloadError("The payload URL must use HTTPS");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? FETCH_TIMEOUT_MS);
  let text: string;
  try {
    const response = await fetchFollowingHttpsRedirects(fetchImpl, url, controller.signal);
    if (!response.ok) {
      throw new PayloadError(`Payload request failed with HTTP ${response.status}`);
    }
    text = await readCapped(response, options.maxBytes ?? MAX_PAYLOAD_BYTES);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new PayloadError("Payload request timed out");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new PayloadError("Payload is not valid JSON");
  }
}
