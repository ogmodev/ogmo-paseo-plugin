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

  server.handle(statusRpc, (_input, { paseo }) => {
    scheduler.attach(paseo);
    return scheduler.status();
  });

  server.handle(syncNowRpc, async (_input, { paseo }) => {
    scheduler.attach(paseo);
    await scheduler.runNow();
    return scheduler.status();
  });

  // Agent creation through the CLI or MCP also arms the scheduler on hosts where no app
  // has connected since the plugin started.
  const removeHook = server.addHook("agent.create.after", async (_payload, { paseo }) => {
    scheduler.attach(paseo);
  });

  return async () => {
    removeHook();
    unsubscribeSettings();
    await scheduler.dispose();
  };
}
