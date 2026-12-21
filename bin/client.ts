import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createHostTransportFactory } from "@getpaseo/client/node";
import type { DaemonTarget } from "./target";

export const PLUGIN_ID = "ogmo-paseo-plugin";

/** The narrow slice of a daemon session the sync CLI uses. */
export interface DaemonConnection {
  /** Reads daemon config. No writes, no plugin RPC. */
  readConfig(): Promise<unknown>;
  /** Invokes one RPC on the OGMO plugin. */
  invoke(method: string, input: unknown): Promise<unknown>;
  close(): Promise<void>;
}

export interface ConnectOptions {
  clientId?: string;
  connectTimeoutMs?: number;
}

export class HeadlessSyncError extends Error {
  override readonly name = "HeadlessSyncError";
}

function isPasswordFailure(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? "";
  const message = error instanceof Error ? error.message : String(error);
  return (
    name.includes("Authentication") ||
    /password|unauthori[sz]ed|forbidden|not admitted|auth(?:entication)? (?:failed|required)/i.test(
      message,
    )
  );
}

/**
 * Dials the local daemon with no password and no local-credential. A configured password on a
 * plain listen target is refused rather than guessed; the owner socket remains the supported
 * credential-free path for password-protected daemons.
 */
export async function connectDaemon(
  target: DaemonTarget,
  options: ConnectOptions = {},
): Promise<DaemonConnection> {
  const transportFactory = createHostTransportFactory(target.connection);
  const client = new DaemonClient({
    // The transport factory supplies the real URL from the resolved target; this is a placeholder.
    url: "ws://localhost/ws",
    clientId: options.clientId ?? `ogmo-sync-${process.pid}`,
    clientType: "cli",
    transportFactory,
    reconnect: { enabled: false },
    // A short-lived client does not need a heartbeat: it either answers or fails fast.
    livenessHeartbeat: false,
    ...(options.connectTimeoutMs !== undefined
      ? { connectTimeoutMs: options.connectTimeoutMs }
      : {}),
    // Deliberately no `password` and no `localCredential`.
  });

  try {
    await client.connect();
    if (target.source === "pid-listen") {
      const status = await client.getDaemonStatus();
      if (status.passwordConfigured) {
        throw new HeadlessSyncError(
          "The daemon requires a password and published no owner endpoint; refusing to guess credentials",
        );
      }
    }
  } catch (error) {
    await client.close().catch(() => undefined);
    if (error instanceof HeadlessSyncError) throw error;
    if (isPasswordFailure(error)) {
      throw new HeadlessSyncError(
        "The daemon requires a password and published no owner endpoint; refusing to guess credentials",
      );
    }
    throw error;
  }

  return {
    readConfig: async () => (await client.getDaemonConfig()).config,
    invoke: (method, input) => client.invokePluginRpc(PLUGIN_ID, method, input),
    close: () => client.close(),
  };
}
