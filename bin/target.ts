import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { uptime } from "node:os";
import path from "node:path";

/**
 * Resolves the address of the local Paseo daemon for a headless client.
 *
 * This is the load-time path the plugin server cannot take on its own: Paseo only hands plugin
 * code its daemon client inside RPC and hook handlers, so an external client has to dial the
 * daemon itself. The rules mirror Paseo's own owner-endpoint lookup (v0.22.x):
 *
 *   1. `ownerEndpoint` in `paseo.pid` — the daemon's private owner socket. Connecting to it as
 *      the daemon's own user needs no credential.
 *   2. `ownerEndpoint` in a still-valid `worker-owner-endpoint.json` — published by a newer
 *      worker under a supervisor up to v0.21.6, which drops the field from `paseo.pid`.
 *   3. The TCP `listen` target — only usable when no password is configured, because without a
 *      password the daemon admits loopback clients as owner (`authMethod: "unprotected"`).
 *
 * The legacy `local-credential` file is deliberately never read or written.
 */

export type DaemonTargetSource = "pid-owner" | "worker-owner-endpoint" | "pid-listen";

export interface DaemonTarget {
  /** A host connection string accepted by `@getpaseo/protocol`'s `parseHostTarget`. */
  connection: string;
  /** Where the target came from. Safe to print. */
  source: DaemonTargetSource;
}

export class DaemonTargetError extends Error {
  override readonly name = "DaemonTargetError";
}

export interface TargetDeps {
  readFile(filePath: string): Promise<string>;
  now(): number;
  uptimeSeconds(): number;
  bootId(): string | null;
  isPidRunning(pid: number): boolean;
}

const BOOT_INSTANT_TOLERANCE_MS = 5_000;

export function defaultTargetDeps(): TargetDeps {
  return {
    readFile: (filePath) => readFile(filePath, "utf8"),
    now: () => Date.now(),
    uptimeSeconds: () => uptime(),
    bootId: () => {
      try {
        return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
      } catch {
        return null;
      }
    },
    isPidRunning,
  };
}

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseJsonFile(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface PidLock {
  pid: number;
  startedAt: string;
  listen: string | null;
  ownerEndpoint: string | null;
  serverId: string | null;
  bootId: string | null;
}

interface WorkerRecord {
  pid: number;
  supervisorPid: number;
  serverId: string;
  ownerEndpoint: string;
  startedAt: string;
  bootId: string | null;
}

function parsePidLock(record: Record<string, unknown>): PidLock | null {
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  if (typeof record.startedAt !== "string") return null;
  if (record.listen !== null && typeof record.listen !== "string") return null;
  if (record.serverId != null && typeof record.serverId !== "string") return null;
  if (record.ownerEndpoint != null && typeof record.ownerEndpoint !== "string") return null;
  if (record.bootId != null && typeof record.bootId !== "string") return null;
  return {
    pid: record.pid,
    startedAt: record.startedAt,
    listen: record.listen as string | null,
    ownerEndpoint: optionalString(record.ownerEndpoint),
    serverId: optionalString(record.serverId),
    bootId: optionalString(record.bootId),
  };
}

function parseWorkerRecord(record: Record<string, unknown>): WorkerRecord | null {
  if (typeof record.pid !== "number" || typeof record.supervisorPid !== "number") return null;
  if (typeof record.serverId !== "string" || typeof record.ownerEndpoint !== "string") return null;
  if (typeof record.startedAt !== "string") return null;
  if (record.bootId != null && typeof record.bootId !== "string") return null;
  if (record.ownerEndpoint.length === 0) return null;
  return {
    pid: record.pid,
    supervisorPid: record.supervisorPid,
    serverId: record.serverId,
    ownerEndpoint: record.ownerEndpoint,
    startedAt: record.startedAt,
    bootId: optionalString(record.bootId),
  };
}

async function readJson(
  filePath: string,
  deps: TargetDeps,
): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await deps.readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return parseJsonFile(raw);
}

function precedesThisBoot(startedAt: string, deps: TargetDeps): boolean {
  const stamped = Date.parse(startedAt);
  if (Number.isNaN(stamped)) return false;
  return stamped < deps.now() - deps.uptimeSeconds() * 1000 - BOOT_INSTANT_TOLERANCE_MS;
}

function writtenDuringThisBoot(
  stamp: { startedAt: string; bootId: string | null },
  deps: TargetDeps,
): boolean {
  const thisBoot = deps.bootId();
  if (stamp.bootId && thisBoot) return stamp.bootId === thisBoot;
  return !precedesThisBoot(stamp.startedAt, deps);
}

/** A record is usable only while the process that stamped it is alive in this boot. */
function stampedProcessRunning(
  stamp: { pid: number; startedAt: string; bootId: string | null },
  deps: TargetDeps,
): boolean {
  if (!writtenDuringThisBoot(stamp, deps)) return false;
  return deps.isPidRunning(stamp.pid);
}

/**
 * Turns a `listen` address into a loopback connection string. Wildcard binds (`0.0.0.0`,
 * `[::]`) become the loopback address of the same family; explicit hosts are kept as-is.
 */
export function normalizeListen(listen: string): string {
  const value = listen.trim().replace(/^tcp:\/\//i, "");
  const ipv6 = /^\[([^\]]+)\]:(\d{1,5})$/.exec(value);
  const ipv4OrHost = /^([^:]+):(\d{1,5})$/.exec(value);

  let host: string;
  let port: string;
  if (ipv6) {
    host = ipv6[1];
    port = ipv6[2];
    if (/^0*(?::0*){1,7}$/.test(host)) host = "::1";
  } else if (ipv4OrHost) {
    host = ipv4OrHost[1];
    port = ipv4OrHost[2];
    if (host === "0.0.0.0" || host === "*") host = "127.0.0.1";
  } else {
    throw new DaemonTargetError(`Unusable Paseo listen target: ${JSON.stringify(listen)}`);
  }

  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw new DaemonTargetError(`Unusable Paseo listen target: ${JSON.stringify(listen)}`);
  }
  return `tcp://${host.includes(":") ? `[${host}]` : host}:${portNumber}`;
}

async function resolveWorkerRecord(
  home: string,
  lock: PidLock,
  deps: TargetDeps,
): Promise<WorkerRecord | null> {
  if (!lock.listen || !lock.serverId) return null;
  const raw = await readJson(path.join(home, "worker-owner-endpoint.json"), deps);
  if (!raw) return null;
  const record = parseWorkerRecord(raw);
  if (!record) return null;
  // Same supervisor and daemon identity, written in this boot, worker still alive.
  if (record.supervisorPid !== lock.pid || record.serverId !== lock.serverId) return null;
  if (!stampedProcessRunning(record, deps)) return null;
  return record;
}

/** Resolves the local daemon target, or throws a DaemonTargetError naming what was missing. */
export async function resolveDaemonTarget(
  home: string,
  deps: TargetDeps = defaultTargetDeps(),
): Promise<DaemonTarget> {
  const lock = await readJson(path.join(home, "paseo.pid"), deps);
  if (!lock) {
    throw new DaemonTargetError(`No Paseo daemon state at ${path.join(home, "paseo.pid")}`);
  }
  const parsed = parsePidLock(lock);
  if (!parsed) {
    throw new DaemonTargetError(`Invalid Paseo daemon state at ${path.join(home, "paseo.pid")}`);
  }

  if (parsed.ownerEndpoint) {
    return { connection: parsed.ownerEndpoint, source: "pid-owner" };
  }

  if (parsed.listen) {
    const worker = await resolveWorkerRecord(home, parsed, deps);
    if (worker) {
      return { connection: worker.ownerEndpoint, source: "worker-owner-endpoint" };
    }
    return { connection: normalizeListen(parsed.listen), source: "pid-listen" };
  }

  throw new DaemonTargetError(
    `No local daemon target: ${path.join(home, "paseo.pid")} has neither ownerEndpoint nor listen`,
  );
}
