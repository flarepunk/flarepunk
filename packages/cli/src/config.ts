import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Config = { runtimeOrigin: string; token: string };

const dir = join(homedir(), ".flarepunk");
const file = join(dir, "config.json");

export function readConfig(): Config {
  const config = JSON.parse(readFileSync(file, "utf8")) as Config;
  if (!config.runtimeOrigin || !config.token) throw new Error("missing_config");
  return config;
}

export function writeConfig(config: Config): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2));
  chmodSync(file, 0o600);
}
