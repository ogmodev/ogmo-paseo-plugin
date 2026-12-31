import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import type { SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  DEFAULT_INTERVAL_HOURS,
  PLANS,
  TIERS,
  TIER_PROFILES,
  WORKLOADS,
  statusRpc,
  syncNowRpc,
  syncSettings,
  type Plan,
  type Tier,
  type TierOverrides,
  type TierProfile,
  type Workload,
} from "../shared/contract";
import { resolveTierMap, selectTierOverride, selectTierProfile } from "../shared/profiles";

const PLAN_LABELS: Record<Plan, string> = {
  go: "Go",
  "go-plus": "Go Plus",
  "go-teams": "Go Teams",
};

const PLAN_OPTIONS: readonly { label: string; value: Plan }[] = PLANS.map((plan) => ({
  label: PLAN_LABELS[plan],
  value: plan,
}));

const WORKLOAD_LABELS: Record<Workload, string> = {
  general: "General",
  engineering: "Engineering",
  fast: "Fast",
};

const WORKLOAD_OPTIONS: readonly { label: string; value: Workload }[] = WORKLOADS.map(
  (workload) => ({
    label: WORKLOAD_LABELS[workload],
    value: workload,
  }),
);

const TIER_LABELS: Record<Tier, string> = {
  heavy: "Heavy",
  balanced: "Balanced",
  light: "Light",
  free: "Free",
};

const TIER_OPTIONS: readonly { label: string; value: Tier }[] = TIERS.map((tier) => ({
  label: TIER_LABELS[tier],
  value: tier,
}));

const TIER_PROFILE_LABELS: Record<TierProfile, string> = {
  standard: "Standard",
  budget: "Budget",
  free: "Free",
  custom: "Custom",
};

const TIER_PROFILE_OPTIONS: readonly { label: string; value: TierProfile }[] = TIER_PROFILES.map(
  (profile) => ({
    label: TIER_PROFILE_LABELS[profile],
    value: profile,
  }),
);

function describeTierMapping(
  tierProfile: TierProfile,
  tierOverrides: TierOverrides,
): string {
  const label = TIER_PROFILE_LABELS[tierProfile];
  const overrides = TIERS.filter((tier) => tierOverrides[tier] !== undefined).map(
    (tier) => `${TIER_LABELS[tier]} carries ${TIER_LABELS[tierOverrides[tier] as Tier]}`,
  );
  return overrides.length > 0 ? `${label}; ${overrides.join(", ")}` : label;
}

const SYNC_INTERVAL_OPTIONS = [1, 2, 4, 6, 8, 12, 24, 48, 168] as const;

function intervalLabel(hours: number): string {
  if (hours === 1) return "1 hour";
  if (hours === 168) return "1 week";
  if (hours === DEFAULT_INTERVAL_HOURS) return `${hours} hours (default)`;
  return `${hours} hours`;
}

function buildIntervalOptions(
  currentHours: number,
): readonly { label: string; value: string }[] {
  const values: number[] = [...SYNC_INTERVAL_OPTIONS];
  if (!values.includes(currentHours)) {
    values.push(currentHours);
  }
  values.sort((a, b) => a - b);
  return values.map((hours) => ({
    label: intervalLabel(hours),
    value: String(hours),
  }));
}

function formatTimestamp(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SyncSettingsScreen(props: PluginSurfaceProps) {
  const theme = props.theme;
  const settings = useSettings(syncSettings);
  const getStatus = useRpc(statusRpc);
  const runSyncNow = useRpc(syncNowRpc);
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["ogmo-paseo-plugin", "status"],
    queryFn: () => getStatus({}),
    // The settings screen is Owner-only; don't poll status behind its error
    // and loading cards.
    enabled: settings.status === "ready",
    refetchInterval: 30_000,
  });
  const syncNow = useMutation({
    mutationFn: () => runSyncNow({}),
    onSuccess: (data) => {
      queryClient.setQueryData(["ogmo-paseo-plugin", "status"], data);
    },
  });
  const payloadUrlRef = useRef<SettingsInputHandle | null>(null);
  const [payloadUrlError, setPayloadUrlError] = useState<string|null>(null);

  if (settings.status === "loading") {
    return (
      <Text style={{ color: theme.colors.foregroundMuted }}>Loading…</Text>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title="Profile sync">
        <SettingsCard>
          <SettingsRow label="Stored settings" error={settings.error} />
          <SettingsAction
            label="Reset stored settings"
            actionLabel="Reset to defaults"
            onPress={() => {
              void settings.reset();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title="Profile sync">
        <SettingsCard>
          <SettingsRow label="Settings" error={settings.error} />
          <SettingsAction
            label="Reload settings"
            actionLabel="Retry"
            onPress={() => {
              void settings.reload();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const statusData = status.data;
  const lastRun = statusData?.lastRun ?? null;
  const tiers = lastRun?.tiers ?? null;
  const nextSyncText = !statusData
    ? "Loading…"
    : !statusData.armed
      ? "Waiting to arm"
      : statusData.nextRunAt
        ? formatTimestamp(statusData.nextRunAt)
        : "Not scheduled";
  const syncNowErrorMessage = syncNow.error ? toErrorMessage(syncNow.error) : null;

  const effectiveTierMap = resolveTierMap(
    settings.values.tierProfile,
    settings.values.tierOverrides,
  );

  const handleTierOverride = (tier: Tier, value: Tier) => {
    void settings.save(
      {
        ...settings.values,
        ...selectTierOverride(
          settings.values.tierProfile,
          settings.values.tierOverrides,
          tier,
          value,
        ),
      },
      settings.revision,
    );
  };

  const handleSavePayloadUrl = () => {
    const draft = payloadUrlRef.current?.getText() ?? "";
    if (!draft.startsWith("https://")) {
      setPayloadUrlError("The payload URL must use HTTPS");
      return;
    }
    const parsed = syncSettings.schema.shape.payloadUrl.safeParse(draft);
    if (!parsed.success) {
      setPayloadUrlError(parsed.error.issues[0]?.message ?? "Enter a valid HTTPS URL");
      return;
    }
    setPayloadUrlError(null);
    void settings.save({ ...settings.values, payloadUrl: parsed.data }, settings.revision);
  };

  return (
    <>
      <SettingsSection title="Plan">
        <SettingsCard>
          <SettingsSelect
            label="OpenCode Go plan"
            value={settings.values.plan}
            options={PLAN_OPTIONS}
            onValueChange={(plan) => {
              void settings.save({ ...settings.values, plan }, settings.revision);
            }}
          />
          <SettingsSelect
            label="Workload profile"
            hint="Which optimizer workload ranking to use"
            value={settings.values.workload}
            options={WORKLOAD_OPTIONS}
            onValueChange={(workload) => {
              void settings.save({ ...settings.values, workload }, settings.revision);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Tier mapping">
        <SettingsCard>
          <SettingsSelect
            label="Mapping profile"
            hint="Which tier's model each profile carries. Standard is identity: the Heavy profile carries the heavy model, Balanced carries balanced, and so on. Budget carries one tier down; Free puts every profile on the free model. Choosing a mapping replaces the per-tier picks below. Changing a per-tier pick away from the mapping switches this to Custom."
            value={settings.values.tierProfile}
            options={TIER_PROFILE_OPTIONS}
            onValueChange={(tierProfile) => {
              void settings.save(
                {
                  ...settings.values,
                  ...selectTierProfile(
                    settings.values.tierProfile,
                    settings.values.tierOverrides,
                    tierProfile,
                  ),
                },
                settings.revision,
              );
            }}
          />
          {TIERS.map((tier) => (
            <SettingsSelect
              key={tier}
              label={`${TIER_LABELS[tier]} profile carries`}
              value={effectiveTierMap[tier]}
              options={TIER_OPTIONS}
              onValueChange={(value) => {
                handleTierOverride(tier, value);
              }}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Schedule">
        <SettingsCard>
          {settings.saveError ? (
            <SettingsRow label="Save error" error={settings.saveError} />
          ) : null}
          <SettingsSwitch
            label="Sync automatically"
            value={settings.values.scheduleEnabled}
            onValueChange={(scheduleEnabled) => {
              void settings.save(
                { ...settings.values, scheduleEnabled },
                settings.revision,
              );
            }}
          />
          <SettingsSelect
            label="Sync every"
            value={String(settings.values.intervalHours)}
            options={buildIntervalOptions(settings.values.intervalHours)}
            onValueChange={(value) => {
              void settings.save(
                { ...settings.values, intervalHours: Number(value) },
                settings.revision,
              );
            }}
          />
          <SettingsInput
            label="Payload URL"
            initialValue={settings.values.payloadUrl}
            // SettingsInput owns the draft, so typing must not write persisted values.
            onChangeText={() => {
              setPayloadUrlError(null);
            }}
            error={payloadUrlError}
            ref={payloadUrlRef}
          />
          <SettingsAction
            label="Save payload URL"
            actionLabel="Save URL"
            onPress={handleSavePayloadUrl}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Status">
        <SettingsCard>
          {statusData ? (
            <>
              <SettingsRow label="Last sync">
                <Text style={{ color: theme.colors.foreground }}>
                  {lastRun
                    ? `${formatTimestamp(lastRun.at)} (${lastRun.outcome}, ${lastRun.trigger})`
                    : "No sync yet"}
                </Text>
              </SettingsRow>
              <SettingsRow label="Result">
                <Text style={{ color: theme.colors.foreground }}>
                  {lastRun ? lastRun.message : "No sync yet"}
                </Text>
              </SettingsRow>
              <SettingsRow label="Tier mapping">
                <Text style={{ color: theme.colors.foreground }}>
                  {lastRun
                    ? describeTierMapping(lastRun.tierProfile, lastRun.tierOverrides)
                    : "No sync yet"}
                </Text>
              </SettingsRow>
              <SettingsRow label="Models">
                {tiers ? (
                  <View>
                    {TIERS.map((tier) => (
                      <Text key={tier} style={{ color: theme.colors.foreground }}>
                        {`${tier}: ${tiers[tier] ?? "none (empty in payload)"}`}
                      </Text>
                    ))}
                  </View>
                ) : (
                  <Text style={{ color: theme.colors.foreground }}>No models yet</Text>
                )}
              </SettingsRow>
              <SettingsRow label="Payload generated">
                <Text style={{ color: theme.colors.foreground }}>
                  {lastRun?.payloadGeneratedAt
                    ? formatTimestamp(lastRun.payloadGeneratedAt)
                    : "Unknown"}
                </Text>
              </SettingsRow>
              <SettingsRow label="Next sync">
                <Text style={{ color: theme.colors.foreground }}>{nextSyncText}</Text>
              </SettingsRow>
            </>
          ) : status.error ? (
            <SettingsRow label="Status" error={toErrorMessage(status.error)} />
          ) : (
            <SettingsRow label="Status">
              <Text style={{ color: theme.colors.foregroundMuted }}>Loading…</Text>
            </SettingsRow>
          )}
          <SettingsAction
            label="Manual sync"
            actionLabel="Sync now"
            disabled={syncNow.isPending || (statusData?.running ?? false)}
            error={syncNowErrorMessage}
            onPress={() => {
              syncNow.mutate();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
