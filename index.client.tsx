import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SyncSettingsScreen } from "./client/settings-screen";
import { statusRpc } from "./shared/contract";

export default function contribute(client: PluginClientContext) {
  // The daemon hands the plugin its config client only inside handlers, so each app
  // that loads the plugin pings the status RPC once to arm the background schedule.
  client.rpc(statusRpc, {}).catch((error: unknown) => {
    console.warn("[ogmo-paseo-plugin] Could not arm the profile sync schedule", error);
  });

  const removeSettings = client.addSettingsScreen({
    id: "sync",
    title: "Profile sync",
    icon: "RefreshCw",
    Component: SyncSettingsScreen,
  });

  return () => {
    removeSettings();
  };
}
