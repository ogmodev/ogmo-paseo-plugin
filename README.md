# OGMO for Paseo

This Paseo plugin keeps four agent profiles on the OpenCode Go models that the [OGMO optimizer](https://github.com/ogmodev/ogmo) at [ogmo.dev/ogmo](https://ogmo.dev/ogmo/) selects for your plan and workload. It creates or updates `opencode-go-heavy`, `opencode-go-balanced`, `opencode-go-light`, and `opencode-go-free` in the daemon config and keeps them current as the published payload changes. The managed profile ids are stable and do not change with the plugin id.

The plugin reads the default payload at `https://ogmo.dev/ogmo/select.json`. It picks the heavy, balanced, light, and free tier models for the chosen OpenCode Go plan (Go, Go Plus, Go Teams) and workload profile (General, Engineering, Fast). Each profile uses provider `opencode`. When the payload publishes no free-tier model (`""` or `null`), the plugin treats `free` as unavailable, logs a warning, skips creating or updating any profile mapped to `free`, and leaves existing models untouched rather than failing or falling back to a paid model.

A tier mapping picks which payload tier's model each profile carries, like the OpenCode plugin's mapping profiles. The default is Standard, the identity mapping: the Heavy profile carries the heavy model, Balanced carries balanced, Light carries light, and Free carries free. Budget ratchets every profile one tier down (Heavy carries balanced, Balanced carries light, Light carries free, Free stays free). Free puts every profile on the free model. Custom preserves your own per-tier picks: choosing a named profile replaces those picks, and changing a per-tier pick away from the chosen profile switches the mapping to Custom automatically, keeping every other tier as it was. The mapping changes only the model each profile carries. Profile names stay as they are.

It runs on a schedule (default every 4 hours, configurable from 1 hour to 1 week), when plan, workload, tier mapping, or payload URL settings change, and on demand via Sync now. Runs are idempotent. Unchanged models and notes mean no config write. Existing profiles keep your name, mode, thinking level, and options when they set them. The plugin manages provider, model, and notes on the four managed profiles. Managed profiles that do not set the auto-accept permission toggle are seeded with auto-accept on (`options.auto_accept: true`), and profiles that do not set a thinking level are seeded with the highest level the carried model offers. Seeding never overwrites a value a profile already sets: an explicit auto-accept off stays off. Notes are regenerated on every sync so the when-to-use guidance agents delegate by always includes your plan, the carried model's dollar allocations per window (5-hour session, weekly, monthly), request rates, and burn rates, plus advice to consider whether the burn is worth it before delegating. Custom notes on managed profiles are replaced, so put personal guidance on your own profiles instead. Notes on other profiles are never touched. One exception: when a profile moves to a new model that does not offer its thinking level, the plugin drops that level and seeds the highest level the new model offers. If the model list cannot be read, the level stays as it is and no thinking level is seeded. A managed profile moved to another provider returns to OpenCode without that provider's mode and options, then reseeds auto-accept and thinking. New profiles start with auto-accept on and the seeded thinking level. It never touches other profiles. Failures appear in the settings Status section and send a Paseo notification.

Data flow stays narrow. Each run sends one HTTPS GET to the payload URL (HTTPS only, 5 MB cap, 20 second timeout, HTTPS-only redirects, model ids validated against `opencode-go/<slug>`). The plugin sends no credentials and collects no telemetry. It writes only `daemon.agentProfiles` via the Paseo SDK config API.

Since Paseo 0.23 the plugin server entry gets its own long-lived service-account client (`server.paseo`, with Owner permissions), so the schedule arms at plugin startup on every host, headless ones included. Handler-scoped clients in 0.23 are disposed when their handler returns, so background work must never store one of those. This package also ships a small CLI that dials the local daemon itself and invokes the same `profiles.sync-now` RPC an app would call, for on-demand runs and external schedulers:

```bash
npm run sync -- --check   # connect and read daemon config only; no plugin RPC, no writes
npm run sync              # invoke profiles.sync-now, verify armed + lastRun outcome/tiers
```

The CLI resolves the local daemon in this order: `ownerEndpoint` from `$PASEO_HOME/paseo.pid`; otherwise a still-valid `ownerEndpoint` from `$PASEO_HOME/worker-owner-endpoint.json` (same supervisor pid and server id, written this boot, worker pid still live); otherwise the TCP `listen` target, with wildcard binds normalized to loopback. It connects with no password, device key, or invite and never reads or writes the retired `local-credential` file. If a password is configured — or 0.23 access control demands a signed-in device or invite on the listen route — but no owner endpoint was published, it fails loudly instead of guessing credentials. Every failure, including an unarmed scheduler, a failed run outcome, or a missing tier, exits non-zero. Output contains no secrets. An external scheduler (cron, systemd timer, or the deployment tooling) can call `npm run sync` on a headless host as an on-demand trigger alongside the plugin's own schedule.

Requires Paseo 0.23.0 or later. The status RPC needs `daemon.read` and Sync now needs `daemon.manage`; plugin settings are Owner-only as before. Profiles need the OpenCode provider with OpenCode Go access to be usable.

## Development

```bash
npm install
npm run typecheck
npm test
npm run sync -- --check
paseo plugin install /absolute/path/to/ogmo-paseo-plugin
paseo plugin reload ogmo-paseo-plugin
paseo plugin logs ogmo-paseo-plugin
```

## Installation

```bash
paseo plugin add git:ogmodev/ogmo-paseo-plugin
```

## Relationship to the optimizer

The plugin consumes only the published schema version 1 contract from the OGMO optimizer project at [github.com/ogmodev/ogmo](https://github.com/ogmodev/ogmo) and [ogmo.dev/ogmo](https://ogmo.dev/ogmo/). Selection comes only from `plans.<plan>.profiles.<workload>.tiers`. Profile notes additionally read the per-tier `explanations` economics (allowance, request rates, burn) from the same payload; explanations are optional, and a payload without them syncs normally with notes that carry the plan and guidance but no figures. The plugin rejects unsupported schema versions and invalid model ids before it writes config. It does not run the optimizer.
