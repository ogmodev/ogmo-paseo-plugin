import {
  DaemonClient,
  getDaemonHelloRejection,
} from "@getpaseo/client/internal/daemon-client";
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

// Hello rejections a credential-free client can only answer with a password, a
// signed-in device, or an invite (Paseo 0.23 access control). Anything else is
// a connectivity or protocol failure and keeps its original error.
const AUTH_REJECTION_REASONS = new Set([
  "password_required",
  "incorrect_password",
  "auth_required",
  "invalid_credential",
  "credential_revoked",
  "invalid_invite",
  "invite_expired",
  "invite_used",
  "account_revoked",
]);

export function isDaemonAuthFailure(error: unknown): boolean {
  const rejection = getDaemonHelloRejection(error);
  if (rejection) return AUTH_REJECTION_REASONS.has(rejection.reason);
  // `getDaemonHelloRejection` is an `instanceof` check, so an error from a
  // different realm or a duplicate copy of the client package misses it. Fall
  // back to the rejection `reason` on the error shape, then to its message.
  // A known non-auth reason (e.g. `incompatible_protocol`) must not fall
  // through to message matching.
  if (typeof error === "object" && error !== null && "reason" in error) {
    const reason = (error as { reason?: unknown }).reason;
    if (typeof reason === "string") return AUTH_REJECTION_REASONS.has(reason);
  }
  const name = (error as { name?: string })?.name ?? "";
  const message = error instanceof Error ? error.message : String(error);
  return (
    name.includes("Authentication") ||
    /password|unauthori[sz]ed|forbidden|not admitted|auth(?:entication)? (?:failed|required)|device (?:credential|access revoked)|credential revoked|(?:invalid|expired|used) invite|invite (?:expired|already used)|account revoked/i.test(
      message,
    )
  );
}

const AUTH_REQUIRED_MESSAGE =
  "The daemon requires a password or a signed-in device/invite and published no owner endpoint; refusing to guess credentials";

/**
 * Dials the local daemon with no password, device key, or local-credential. Access control on
 * a plain listen target (a daemon password, or 0.23 protected mode demanding a signed-in
 * device or invite) is refused rather than guessed; the owner socket remains the supported
 * credential-free path for protected daemons.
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
        throw new HeadlessSyncError(AUTH_REQUIRED_MESSAGE);
      }
    }
  } catch (error) {
    await client.close().catch(() => undefined);
    if (error instanceof HeadlessSyncError) throw error;
    if (isDaemonAuthFailure(error)) {
      throw new HeadlessSyncError(AUTH_REQUIRED_MESSAGE);
    }
    throw error;
  }

  return {
    readConfig: async () => (await client.getDaemonConfig()).config,
    invoke: (method, input) => client.invokePluginRpc(PLUGIN_ID, method, input),
    close: () => client.close(),
  };
}
