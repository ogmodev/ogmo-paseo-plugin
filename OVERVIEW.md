## What it does

This plugin keeps four Paseo agent profiles on the OpenCode Go models that the [OGMO optimizer](https://github.com/ogmodev/ogmo) at [ogmo.dev/ogmo](https://ogmo.dev/ogmo/) selects for your plan and workload. It reads the default payload at `https://ogmo.dev/ogmo/select.json` and writes profiles `opencode-go-heavy`, `opencode-go-balanced`, `opencode-go-light`, and `opencode-go-free` to the daemon config. Each profile uses provider `opencode`. The managed profile ids are stable and do not change with the plugin id.

## How it works

The plugin fetches the payload, reads `plans.<plan>.profiles.<workload>.tiers`, and applies the heavy, balanced, light, and free model ids. It runs on a schedule, when plan, workload, or payload URL settings change, and when you choose Sync now. The default interval is 4 hours. You can set 1 hour to 1 week (168 hours). Runs are idempotent. Unchanged models cause no config write.

Existing profiles keep your name, mode, thinking level, options, and notes. The plugin manages only provider and model on existing profiles. When a profile moves to a new model that does not offer its thinking level, the plugin clears that level so the model's default applies. If you moved a managed profile to another provider, the plugin moves it back to OpenCode and drops that provider's mode, thinking level, and options. It never changes other profiles. New profiles start with plugin default names and tier notes and no mode, so they use the OpenCode provider's default mode.

Failures appear in the settings Status section. Failures also send a Paseo notification.

## Setup

Requires Paseo 0.20.1 or later. The manifest declares no operating system limit. The plugin runs on the Paseo daemon host.

Profiles need the OpenCode provider with OpenCode Go access to be usable. The plugin needs no account, token, or credentials of its own and sends none.

Choose plan and workload in plugin settings. Settings apply to the host. Defaults are plan Go and workload General. You can point the payload URL at another HTTPS URL that publishes the same schema version 1 contract.

## Settings and capabilities

- Plan: Go (default), Go Plus, or Go Teams.
- Workload: General (default), Engineering, or Fast.
- Schedule: on (default) or off.
- Interval: 1 to 168 hours, default 4 hours.
- Payload URL: HTTPS URL. Default is `https://ogmo.dev/ogmo/select.json`.
- Sync now: fetch the payload and apply tiers now.

The plugin creates missing managed profiles. It updates provider and model on existing managed profiles. It leaves other profiles and your other profile fields unchanged. It writes nothing when tiers already match.

## Data read and permissions

The plugin reads the payload URL and reads and writes `daemon.agentProfiles` through the Paseo SDK config API. Each run sends one HTTPS GET to the payload URL. It sends no credentials, prompts, or tool results, and it collects no telemetry. The payload host sees the request from the daemon host. The plugin uses only the daemon config API for `agentProfiles` and Paseo notifications.

## Limits

Paseo gives plugin server code its daemon client only inside RPC and hook handlers. The schedule arms when any Paseo app loads the plugin and pings the status RPC, or when an agent is created. Nothing runs before the schedule arms.

The plugin reads schema version 1 payloads only. Payload URLs must use HTTPS. Requests time out after 20 seconds and stop at 5 MB. Redirects are followed only to HTTPS locations, at most 3 times. Each model id must match `opencode-go/<slug>`. Invalid payloads fail the run and change nothing.

The daemon config API has no compare-and-swap. A sync reads the profile list and writes it back, so a profile edit saved from another client in the same instant can be overwritten. Writes happen only when a managed model changes.
