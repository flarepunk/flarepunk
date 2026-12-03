import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeConfig } from "./config.ts";

export async function init(flags: Map<string, string>): Promise<void> {
  const owner = flags.get("owner");
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const dashboardOrigin = flags.get("dashboard-origin") ?? "http://localhost:5173";
  if (!owner || !token) throw new Error("init requires --owner and CLOUDFLARE_API_TOKEN");
  const runtime = runtimeDir();
  const accountId = flags.get("account-id") ?? (await accountFromWrangler(runtime));
  const databaseId = await createDatabase(runtime);
  writeDatabaseId(runtime, databaseId, dashboardOrigin);
  await wrangler(runtime, ["d1", "migrations", "apply", "flarepunk", "--remote"]);
  const bootstrap = crypto.randomUUID() + crypto.randomUUID();
  await secret(runtime, "CF_API_TOKEN", token);
  await secret(runtime, "CF_ACCOUNT_ID", accountId);
  await secret(runtime, "BOOTSTRAP_TOKEN", bootstrap);
  const deployed = await wrangler(runtime, ["deploy"]);
  const origin = workerOrigin(deployed);
  const response = await fetch(new URL("/bootstrap", origin), {
    method: "POST",
    headers: { authorization: `Bearer ${bootstrap}`, "content-type": "application/json" },
    body: JSON.stringify({ subject: owner }),
  });
  const payload = (await response.json()) as { token?: string; error?: string };
  if (!response.ok || !payload.token) throw new Error(payload.error ?? "bootstrap_failed");
  writeConfig({ runtimeOrigin: origin, token: payload.token });
  process.stdout.write(`${origin}\n`);
}

function runtimeDir(): string {
  const candidates = [join(process.cwd(), "apps/runtime"), join(process.cwd(), "../../apps/runtime")];
  const found = candidates.find((dir) => existsSync(join(dir, "wrangler.json")));
  if (!found) throw new Error("apps/runtime not found");
  return found;
}

async function createDatabase(cwd: string): Promise<string> {
  const output = await wrangler(cwd, ["d1", "create", "flarepunk"]);
  const match = output.match(/database_id\s*=\s*"([^"]+)"/) ?? output.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (!match?.[1]) throw new Error("database_id missing");
  return match[1];
}

function writeDatabaseId(cwd: string, databaseId: string, dashboardOrigin: string): void {
  const path = join(cwd, "wrangler.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as {
    vars: { DASHBOARD_ORIGINS: string };
    d1_databases: { database_id: string }[];
  };
  config.d1_databases[0]!.database_id = databaseId;
  const origins = new Set(config.vars.DASHBOARD_ORIGINS.split(",").map((item) => item.trim()).filter(Boolean));
  origins.add(dashboardOrigin);
  config.vars.DASHBOARD_ORIGINS = [...origins].join(",");
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
}

async function accountFromWrangler(cwd: string): Promise<string> {
  const output = await wrangler(cwd, ["whoami"]);
  const match = output.match(/[0-9a-f]{32}/i);
  if (!match) throw new Error("account id missing; pass --account-id");
  return match[0];
}

async function secret(cwd: string, name: string, value: string): Promise<void> {
  await wrangler(cwd, ["secret", "put", name], value);
}

function workerOrigin(output: string): string {
  const match = output.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
  if (!match) throw new Error("runtime url missing");
  return match[0];
}

function wrangler(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("pnpm", ["exec", "wrangler", ...args], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(stderr || stdout || `wrangler ${args.join(" ")} failed`));
      else resolve(`${stdout}\n${stderr}`);
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}
