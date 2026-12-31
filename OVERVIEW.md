## What it does

This plugin keeps four Paseo agent profiles on the OpenCode Go models that the [OGMO optimizer](https://github.com/ogmodev/ogmo) at [ogmo.dev/ogmo](https://ogmo.dev/ogmo/) selects for your plan and workload. It reads the default payload at `https://ogmo.dev/ogmo/select.json` and writes profiles `opencode-go-heavy`, `opencode-go-balanced`, `opencode-go-light`, and `opencode-go-free` to the daemon config. Each profile uses provider `opencode`. The managed profile ids are stable and do not change with the plugin id.

## How it works

The plugin fetches the payload, reads `plans.<plan>.profiles.<workload>.tiers`, and applies the heavy, balanced, light, and free model ids through the tier mapping. When the payload publishes an empty free tier (`""` or `null`), `free` is treated as unavailable: any profile mapped to `free` is skipped with a warning and left untouched (missing `opencode-go-free` is not created, and no paid model is substituted). The mapping is Standard by default (identity: each profile carries its own tier's model), Budget (each profile one tier down, clamped at free), or Free (every profile on the free model), Choosing a named mapping replaces the per-tier picks; a pick away from the mapping switches it to Custom. It runs on a schedule, when plan, workload, tier mapping, or payload URL settings change, and when you choose Sync now. The default interval is 4 hours. You can set 1 hour to 1 week (168 hours). Runs are idempotent. Unchanged models and notes cause no config write.

Existing profiles keep your name, mode, thinking level, and options when they set them. The plugin manages provider, model, and notes on existing managed profiles. Managed profiles that do not set the auto-accept permission toggle are seeded with auto-accept on, and profiles that do not set a thinking level are seeded with the highest level the carried model offers. Seeding never overwrites a value a profile already sets: an explicit auto-accept off stays off. Notes are regenerated on every sync so the when-to-use guidance always includes your plan, the carried model's dollar allocations per window (5-hour session, weekly, monthly), request rates, and burn rates, plus advice to consider whether the burn is worth it before delegating. Custom notes on managed profiles are replaced; put personal guidance on your own profiles instead. When a profile moves to a new model that does not offer its thinking level, the plugin drops that level and seeds the highest level the new model offers. If you moved a managed profile to another provider, the plugin moves it back to OpenCode and drops that provider's mode, thinking level, and options. It never changes other profiles. New profiles start with plugin default names, generated tier notes, auto-accept on, and the seeded thinking level when the model catalog offers one.

Failures appear in the settings Status section. Failures also send a Paseo notification.

## Setup

Requires Paseo 0.23.0 or later. The manifest declares no operating system limit. The plugin runs on the Paseo daemon host. Plugin settings are Owner-only (`daemon.manage`); the status RPC itself needs only `daemon.read`, and Sync now needs `daemon.manage`.

Profiles need the OpenCode provider with OpenCode Go access to be usable. The plugin needs no account, token, or credentials of its own and sends none.

Choose plan and workload in plugin settings. Settings apply to the host. Defaults are plan Go and workload General. You can point the payload URL at another HTTPS URL that publishes the same schema version 1 contract.

## Settings and capabilities

- Plan: Go (default), Go Plus, or Go Teams.
- Workload: General (default), Engineering, or Fast.
- Tier mapping: Standard, Budget, Free, or Custom. Standard is the identity default. Choosing a named mapping replaces the per-tier picks below it; changing a per-tier pick away from the mapping switches to Custom. The mapping changes only which model each profile carries; profile names are unchanged, and the regenerated notes quote the carried model's figures.
- Schedule: on (default) or off.
- Interval: 1 to 168 hours, default 4 hours.
- Payload URL: HTTPS URL. Default is `https://ogmo.dev/ogmo/select.json`.
- Sync now: fetch the payload and apply tiers now.

The plugin creates missing managed profiles. It updates provider, model, and notes on existing managed profiles, and seeds auto-accept and thinking level only where a managed profile does not set them. It leaves other profiles and your other profile fields unchanged. It writes nothing when tiers and notes already match.

## Data read and permissions

The plugin reads the payload URL and reads and writes `daemon.agentProfiles` through the Paseo SDK config API. Each run sends one HTTPS GET to the payload URL. It sends no credentials, prompts, or tool results, and it collects no telemetry. The payload host sees the request from the daemon host. The plugin uses only the daemon config API for `agentProfiles` and Paseo notifications.

## Limits

Since Paseo 0.23 the plugin server code has its own long-lived service-account daemon client, so the schedule arms at plugin startup on every host, including headless ones. The package also includes a headless sync CLI (`npm run sync`, or `npm run sync -- --check` for a read-only connectivity check) for on-demand runs and external schedulers. It resolves the daemon from `ownerEndpoint` in `paseo.pid`, then from a valid `worker-owner-endpoint.json`, then from the TCP `listen` target; it connects with no password, device key, or invite and never touches `local-credential`. If a configured password — or access control demanding a signed-in device or invite on the listen route — applies but no owner endpoint was published, or the scheduler is unarmed, a run fails, or a tier is missing, the CLI exits non-zero.

The plugin reads schema version 1 payloads only. Payload URLs must use HTTPS. Requests time out after 20 seconds and stop at 5 MB. Redirects are followed only to HTTPS locations, at most 3 times. Each model id must match `opencode-go/<slug>`. Invalid payloads fail the run and change nothing.

The daemon config API has no compare-and-swap. A sync reads the profile list and writes it back, so a profile edit saved from another client in the same instant can be overwritten. Writes happen only when a managed model or its notes change.
