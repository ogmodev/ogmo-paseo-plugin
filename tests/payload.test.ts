import { test } from "node:test";
import assert from "node:assert/strict";
import { PLANS, WORKLOADS, type Plan } from "../shared/contract";
import { PayloadError, fetchPayload, selectTiers } from "../server/payload";
import {
  asRecord,
  cloneUnknown,
  fixtureGeneratedAt,
  fixturePlanTiers,
  fixtureTiers,
  loadFixture,
  planEntry,
  workloadEntry,
} from "./fixture";

const FIXTURE: unknown = loadFixture();

function thrownBy(fn: () => unknown): PayloadError {
  try {
    fn();
  } catch (error) {
    if (error instanceof PayloadError) return error;
    throw new Error(
      `expected PayloadError, got ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  throw new Error("expected PayloadError, but nothing was thrown");
}

async function rejectionOf(promise: Promise<unknown>): Promise<PayloadError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PayloadError) return error;
    throw new Error(
      `expected PayloadError rejection, got ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  throw new Error("expected PayloadError rejection, but the promise resolved");
}

for (const plan of PLANS) {
  for (const workload of WORKLOADS) {
    test(`selectTiers ${plan}/${workload} returns the fixture tiers for that workload`, () => {
      const selection = selectTiers(FIXTURE, plan, workload);
      assert.deepEqual(selection.tiers, fixtureTiers(FIXTURE, plan, workload));
      assert.equal(selection.generatedAt, fixtureGeneratedAt(FIXTURE, plan, workload));
    });
  }
}

test("selectTiers returns per-tier stats from explanations", () => {
  const selection = selectTiers(FIXTURE, "go", "general");
  assert.deepEqual(selection.stats.heavy, {
    monthlyAllowance: 15,
    turnCostUsd: 0.003797,
    quotaBurnPct: 25.32,
    requestsPer5h: 790,
    requestsPerMonth: 3950,
  });
  assert.deepEqual(selection.stats.free, {
    monthlyAllowance: null,
    turnCostUsd: 0,
    quotaBurnPct: 0,
    requestsPer5h: "unlimited",
    requestsPerMonth: "unlimited",
  });
});

test("selectTiers yields null stats when explanations are absent", () => {
  const clone = cloneUnknown(FIXTURE);
  delete workloadEntry(clone, "go", "general").explanations;
  const selection = selectTiers(clone, "go", "general");
  assert.deepEqual(selection.stats, {
    heavy: null,
    balanced: null,
    light: null,
    free: null,
  });
  assert.equal(selection.tiers.heavy, fixtureTiers(FIXTURE, "go", "general").heavy);
});

test("selectTiers drops only the malformed tier's stats", () => {
  const clone = cloneUnknown(FIXTURE);
  const explanations = asRecord(workloadEntry(clone, "go", "general").explanations, "explanations");
  asRecord(explanations.heavy, "explanations.heavy").monthly_allowance = "lots";
  const selection = selectTiers(clone, "go", "general");
  assert.equal(selection.stats.heavy, null);
  assert.equal(selection.stats.balanced?.turnCostUsd, 0);
});

test("selectTiers falls back to plan tiers for general when profiles is absent", () => {
  const clone = cloneUnknown(FIXTURE);
  const plan = planEntry(clone, "go-plus");
  delete plan.profiles;
  const selection = selectTiers(clone, "go-plus", "general");
  assert.deepEqual(selection.tiers, fixturePlanTiers(clone, "go-plus"));
});

test("selectTiers falls back to plan tiers for general when the general profile is missing", () => {
  const clone = cloneUnknown(FIXTURE);
  const profiles = asRecord(planEntry(clone, "go").profiles, "plans.go.profiles");
  delete profiles.general;
  const selection = selectTiers(clone, "go", "general");
  assert.deepEqual(selection.tiers, fixturePlanTiers(clone, "go"));
});

test("selectTiers resolves a workload profile when plan-level tiers is absent", () => {
  const clone = cloneUnknown(FIXTURE);
  const plan = planEntry(clone, "go");
  delete plan.tiers;
  const selection = selectTiers(clone, "go", "engineering");
  assert.deepEqual(selection.tiers, fixtureTiers(FIXTURE, "go", "engineering"));
});

test("selectTiers rejects general when both the general profile and plan tiers are absent", () => {
  const clone = cloneUnknown(FIXTURE);
  const plan = planEntry(clone, "go");
  delete plan.tiers;
  const profiles = asRecord(plan.profiles, "plans.go.profiles");
  delete profiles.general;
  const error = thrownBy(() => selectTiers(clone, "go", "general"));
  assert.match(error.message, /malformed/);
});

test("selectTiers rejects a non-general workload when profiles is absent", () => {
  const clone = cloneUnknown(FIXTURE);
  const plan = planEntry(clone, "go-plus");
  delete plan.profiles;
  const error = thrownBy(() => selectTiers(clone, "go-plus", "engineering"));
  assert.match(error.message, /engineering/);
});

test("selectTiers rejects a missing non-general workload entry", () => {
  const clone = cloneUnknown(FIXTURE);
  const profiles = asRecord(planEntry(clone, "go").profiles, "plans.go.profiles");
  delete profiles.engineering;
  const error = thrownBy(() => selectTiers(clone, "go", "engineering"));
  assert.match(error.message, /engineering/);
});

test("selectTiers rejects an unknown plan and lists the available plans", () => {
  const error = thrownBy(() => selectTiers(FIXTURE, "enterprise" as unknown as Plan, "general"));
  assert.match(error.message, /enterprise/);
  for (const plan of PLANS) {
    assert.ok(error.message.includes(plan), `message should list ${plan}: ${error.message}`);
  }
});

test("selectTiers rejects schema_version 2", () => {
  const clone = cloneUnknown(FIXTURE);
  asRecord(clone, "root").schema_version = 2;
  const error = thrownBy(() => selectTiers(clone, "go", "general"));
  assert.match(error.message, /schema_version 2/);
});

for (const badModel of ["opencode-go/../x", "evil/model", ""]) {
  test(`selectTiers rejects tier model ${JSON.stringify(badModel)}`, () => {
    const clone = cloneUnknown(FIXTURE);
    const tiers = asRecord(workloadEntry(clone, "go", "general").tiers, "tiers");
    tiers.heavy = badModel;
    const error = thrownBy(() => selectTiers(clone, "go", "general"));
    assert.match(error.message, /tiers\.heavy/);
  });
}

test("selectTiers rejects a bad tier model on the plan fallback path", () => {
  const clone = cloneUnknown(FIXTURE);
  const plan = planEntry(clone, "go");
  delete plan.profiles;
  const tiers = asRecord(plan.tiers, "plans.go.tiers");
  tiers.free = "evil/model";
  const error = thrownBy(() => selectTiers(clone, "go", "general"));
  assert.match(error.message, /tiers\.free/);
});

for (const emptyFree of ["", null]) {
  test(`selectTiers normalizes empty free tier (${JSON.stringify(emptyFree)}) to null`, () => {
    const clone = cloneUnknown(FIXTURE);
    const tiers = asRecord(workloadEntry(clone, "go", "general").tiers, "tiers");
    tiers.free = emptyFree;
    const selection = selectTiers(clone, "go", "general");
    assert.equal(selection.tiers.free, null);
    assert.equal(selection.tiers.heavy, fixtureTiers(FIXTURE, "go", "general").heavy);
  });
}

test("selectTiers accepts an empty free tier on the plan fallback path", () => {
  const clone = cloneUnknown(FIXTURE);
  const plan = planEntry(clone, "go");
  delete plan.profiles;
  const tiers = asRecord(plan.tiers, "plans.go.tiers");
  tiers.free = "";
  const selection = selectTiers(clone, "go", "general");
  assert.equal(selection.tiers.free, null);
});

test("selectTiers rejects a missing free tier", () => {
  const clone = cloneUnknown(FIXTURE);
  const tiers = asRecord(workloadEntry(clone, "go", "general").tiers, "tiers");
  delete tiers.free;
  const error = thrownBy(() => selectTiers(clone, "go", "general"));
  assert.match(error.message, /tiers\.free/);
});

const HTTPS_URL = "https://example.test/select.json";

function fetchReturning(response: Response): typeof fetch {
  return async () => response;
}

interface RecordedFetch {
  impl: typeof fetch;
  calls: string[];
  inits: Array<RequestInit | undefined>;
}

function recordingFetch(handler: (url: string, index: number) => Response): RecordedFetch {
  const calls: string[] = [];
  const inits: Array<RequestInit | undefined> = [];
  const impl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    inits.push(init);
    return handler(url, calls.length - 1);
  };
  return { impl, calls, inits };
}

test("fetchPayload rejects http:// URLs without fetching", async () => {
  let calls = 0;
  const impl: typeof fetch = async () => {
    calls++;
    return new Response("{}", { status: 200 });
  };
  const error = await rejectionOf(
    fetchPayload("http://example.test/select.json", { fetchImpl: impl }),
  );
  assert.match(error.message, /HTTPS/);
  assert.equal(calls, 0);
});

test("fetchPayload rejects non-2xx responses", async () => {
  const error = await rejectionOf(
    fetchPayload(HTTPS_URL, { fetchImpl: fetchReturning(new Response("boom", { status: 500 })) }),
  );
  assert.match(error.message, /HTTP 500/);
});

test("fetchPayload rejects invalid JSON", async () => {
  const error = await rejectionOf(
    fetchPayload(HTTPS_URL, {
      fetchImpl: fetchReturning(
        new Response("not json", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    }),
  );
  assert.match(error.message, /not valid JSON/);
});

test("fetchPayload returns the parsed JSON on success", async () => {
  const value = await fetchPayload(HTTPS_URL, {
    fetchImpl: fetchReturning(
      new Response(JSON.stringify({ ok: true, n: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  });
  assert.deepEqual(value, { ok: true, n: 1 });
});

test("fetchPayload rejects a body whose content-length exceeds maxBytes", async () => {
  const response = new Response("{}", { status: 200 });
  response.headers.set("content-length", "999999");
  const error = await rejectionOf(
    fetchPayload(HTTPS_URL, { fetchImpl: fetchReturning(response), maxBytes: 1024 }),
  );
  assert.match(error.message, /999999/);
  assert.match(error.message, /1024/);
});

test("fetchPayload rejects a streamed body exceeding maxBytes without content-length", async () => {
  const response = new Response("x".repeat(64), { status: 200 });
  response.headers.delete("content-length");
  assert.equal(response.headers.get("content-length"), null);
  const error = await rejectionOf(
    fetchPayload(HTTPS_URL, { fetchImpl: fetchReturning(response), maxBytes: 16 }),
  );
  assert.match(error.message, /exceeds the 16-byte limit/);
});

test("fetchPayload follows an https redirect (relative location) and succeeds", async () => {
  const fake = recordingFetch((_url, index) =>
    index === 0
      ? new Response(null, { status: 302, headers: { location: "/moved/select.json" } })
      : new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
  );
  const value = await fetchPayload(HTTPS_URL, { fetchImpl: fake.impl });
  assert.deepEqual(value, { ok: true });
  assert.deepEqual(fake.calls, [HTTPS_URL, "https://example.test/moved/select.json"]);
  assert.equal(fake.inits.length, 2);
  for (const init of fake.inits) {
    assert.equal(init?.redirect, "manual");
  }
});

test("fetchPayload refuses a redirect to http without requesting it", async () => {
  const fake = recordingFetch(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://evil.example/select.json" },
      }),
  );
  const error = await rejectionOf(fetchPayload(HTTPS_URL, { fetchImpl: fake.impl }));
  assert.match(error.message, /redirected to a non-HTTPS/);
  assert.deepEqual(fake.calls, [HTTPS_URL]);
  assert.ok(fake.calls.every((url) => url.startsWith("https://")));
});

test("fetchPayload rejects more than 3 redirects", async () => {
  const fake = recordingFetch(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://example.test/loop.json" },
      }),
  );
  const error = await rejectionOf(fetchPayload(HTTPS_URL, { fetchImpl: fake.impl }));
  assert.match(error.message, /more than 3/);
  assert.equal(fake.calls.length, 4);
});

test("fetchPayload times out when fetch never resolves until the abort signal fires", async () => {
  let fetchCalls = 0;
  const impl: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      fetchCalls++;
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("fetch called without a signal"));
        return;
      }
      signal.addEventListener("abort", () => {
        reject(new Error("aborted by timeout"));
      });
    });
  const error = await rejectionOf(fetchPayload(HTTPS_URL, { fetchImpl: impl, timeoutMs: 20 }));
  assert.match(error.message, /timed out/);
  assert.equal(fetchCalls, 1);
});
