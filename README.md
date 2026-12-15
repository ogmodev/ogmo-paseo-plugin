# OGMO for Paseo

This Paseo plugin keeps four agent profiles on the OpenCode Go models that the [OGMO optimizer](https://github.com/ogmodev/ogmo) at [ogmo.dev/ogmo](https://ogmo.dev/ogmo/) selects for your plan and workload. It creates or updates `opencode-go-heavy`, `opencode-go-balanced`, `opencode-go-light`, and `opencode-go-free` in the daemon config and keeps them current as the published payload changes. The managed profile ids are stable and do not change with the plugin id.

The plugin reads the default payload at `https://ogmo.dev/ogmo/select.json`. It picks the heavy, balanced, light, and free tier models for the chosen OpenCode Go plan (Go, Go Plus, Go Teams) and workload profile (General, Engineering, Fast). Each profile uses provider `opencode`.

It runs on a schedule (default every 4 hours, configurable from 1 hour to 1 week), when plan, workload, or payload URL settings change, and on demand via Sync now. Runs are idempotent. Unchanged models mean no config write. Existing profiles keep your name, mode, thinking level, options, and notes. The plugin manages only provider and model. One exception: when a profile moves to a new model that does not offer its thinking level, the plugin clears that level so the model's default applies. If the model list cannot be read, the level stays as it is. A managed profile moved to another provider returns to OpenCode without that provider's mode and options. New profiles have no mode, so they use the OpenCode provider's default. It never touches other profiles. Failures appear in the settings Status section and send a Paseo notification.

Data flow stays narrow. Each run sends one HTTPS GET to the payload URL (HTTPS only, 5 MB cap, 20 second timeout, HTTPS-only redirects, model ids validated against `opencode-go/<slug>`). The plugin sends no credentials and collects no telemetry. It writes only `daemon.agentProfiles` via the Paseo SDK config API.

One limit shapes scheduling. Paseo gives plugin server code its daemon client only inside RPC and hook handlers, so the schedule arms when any Paseo app loads the plugin (it pings a status RPC) or an agent is created. Until then nothing runs.

Requires Paseo 0.20.1 or later. Profiles need the OpenCode provider with OpenCode Go access to be usable.

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin install /absolute/path/to/ogmo-paseo-plugin
paseo plugin reload ogmo-paseo-plugin
paseo plugin logs ogmo-paseo-plugin
```

## Installation

```bash
paseo plugin add git:ogmodev/ogmo-paseo-plugin
```

## Relationship to the optimizer

The plugin consumes only the published schema version 1 contract from the OGMO optimizer project at [github.com/ogmodev/ogmo](https://github.com/ogmodev/ogmo) and [ogmo.dev/ogmo](https://ogmo.dev/ogmo/). Selection comes only from `plans.<plan>.profiles.<workload>.tiers`. The plugin rejects unsupported schema versions and invalid model ids before it writes config. It does not run the optimizer.
