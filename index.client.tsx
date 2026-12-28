import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SyncSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  // No startup ping: since Paseo 0.23 the server entry attaches its own
  // long-lived service-account client and arms the schedule itself, so an app
  // connecting (or a collaborator without `daemon.manage`) is not needed.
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
