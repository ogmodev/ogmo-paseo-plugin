#!/usr/bin/env -S node --import tsx
import { homedir } from "node:os";
import path from "node:path";
import { connectDaemon } from "./client";
import { run } from "./run";
import { resolveDaemonTarget } from "./target";

async function main(): Promise<void> {
  const home = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const code = await run(process.argv.slice(2), home, {
    resolveTarget: (targetHome) => resolveDaemonTarget(targetHome),
    connect: (target) => connectDaemon(target),
    log: (line) => process.stdout.write(`${line}\n`),
    error: (line) => process.stderr.write(`${line}\n`),
  });
  process.exit(code);
}

void main();
