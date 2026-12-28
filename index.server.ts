import type { PluginServerContext } from "@getpaseo/plugin/server";
import { statusRpc, syncNowRpc, syncSettings } from "./shared/contract";
import { fetchPayload } from "./server/payload";
import { ProfileSyncScheduler } from "./server/scheduler";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(syncSettings);

  const scheduler = new ProfileSyncScheduler({
    async readSettings() {
      const state = await settings.read();
      return state.status === "ready"
        ? { status: "ready", values: state.values }
        : { status: "invalid", error: state.error };
    },
    fetchPayload: (url) => fetchPayload(url),
    async onFailure(result) {
      await server.notifications.send({
        title: "OGMO for Paseo: sync failed",
        body: result.message,
        key: "ogmo-paseo-plugin:sync-failed",
      });
    },
    log: (message) => console.log(`[ogmo-paseo-plugin] ${message}`),
  });

  const unsubscribeSettings = settings.subscribe(() => scheduler.onSettingsChanged());

  // Paseo 0.23: handler and hook contexts carry a caller-scoped `paseo` that is
  // disposed when the handler returns, so the scheduler must never store one of
  // those. `server.paseo` is the plugin's own long-lived service-account client
  // (Owner permissions), meant for background timers like this scheduler, and it
  // is connected before this entry runs. Attaching it here arms the schedule at
  // plugin startup, with no app or agent connection needed.
  scheduler.attach(server.paseo);

  server.handle(statusRpc, () => scheduler.status());

  server.handle(syncNowRpc, async () => {
    await scheduler.runNow();
    return scheduler.status();
  });

  return async () => {
    unsubscribeSettings();
    await scheduler.dispose();
  };
}
