import { readFileSync } from "node:fs";

/** The real published optimizer payload, copied verbatim to tests/fixtures/select.json. */
export interface FixtureTiers {
  heavy: string;
  balanced: string;
  light: string;
  free: string;
}

export function loadFixture(): unknown {
  const text = readFileSync(new URL("./fixtures/select.json", import.meta.url), "utf8");
  return JSON.parse(text) as unknown;
}

export function cloneUnknown(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

export function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`fixture ${context} is not an object`);
  }
  return value as Record<string, unknown>;
}

export function asString(value: unknown, context: string): string {
  if (typeof value !== "string") {
    throw new Error(`fixture ${context} is not a string`);
  }
  return value;
}

export function tierSetFrom(value: unknown, context: string): FixtureTiers {
  const record = asRecord(value, context);
  return {
    heavy: asString(record.heavy, `${context}.heavy`),
    balanced: asString(record.balanced, `${context}.balanced`),
    light: asString(record.light, `${context}.light`),
    free: asString(record.free, `${context}.free`),
  };
}

export function planEntry(fixture: unknown, plan: string): Record<string, unknown> {
  const plans = asRecord(asRecord(fixture, "root").plans, "plans");
  return asRecord(plans[plan], `plans.${plan}`);
}

export function workloadEntry(fixture: unknown, plan: string, workload: string): Record<string, unknown> {
  const profiles = asRecord(planEntry(fixture, plan).profiles, `plans.${plan}.profiles`);
  return asRecord(profiles[workload], `plans.${plan}.profiles.${workload}`);
}

export function fixtureTiers(fixture: unknown, plan: string, workload: string): FixtureTiers {
  return tierSetFrom(
    workloadEntry(fixture, plan, workload).tiers,
    `plans.${plan}.profiles.${workload}.tiers`,
  );
}

export function fixturePlanTiers(fixture: unknown, plan: string): FixtureTiers {
  return tierSetFrom(planEntry(fixture, plan).tiers, `plans.${plan}.tiers`);
}

export function fixtureGeneratedAt(fixture: unknown, plan: string, workload: string): string | null {
  const own = workloadEntry(fixture, plan, workload).generated_at;
  if (typeof own === "string") return own;
  const root = asRecord(fixture, "root");
  return typeof root.generated_at === "string" ? root.generated_at : null;
}
