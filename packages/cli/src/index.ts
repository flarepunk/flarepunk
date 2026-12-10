import { operationByName, type OperationName } from "@flarepunk/core";
import { createClient } from "@flarepunk/sdk";
import { readConfig } from "./config.ts";
import { init } from "./init.ts";
import { serveMcp } from "./mcp.ts";
import { connect, disconnect } from "./connect.ts";
import { runExport } from "./export.ts";

const [command, ...rest] = process.argv.slice(2);

try {
  if (command === "init") await init(flags(rest));
  else if (command === "mcp") await serveMcp();
  else if (command === "call") await call(rest[0], rest[1]);
  else if (command === "connect") await connect(rest[0]);
  else if (command === "export") await runExport(flags(rest));
  else if (command === "disconnect") await disconnect();
  else {
    process.stderr.write(
      "usage: flarepunk init | call <operation> [json] | mcp | connect [status] | export --project <id|name> [--out <file>]\n",
    );
    process.exit(1);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "failed"}\n`);
  process.exit(1);
}

function flags(args: string[]): Map<string, string> {
  const parsed = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg?.startsWith("--")) continue;
    parsed.set(arg.slice(2), args[i + 1] ?? "");
    i += 1;
  }
  return parsed;
}

async function call(name: string | undefined, raw: string | undefined): Promise<void> {
  if (!name || !operationByName(name)) throw new Error("unknown_operation");
  const config = readConfig();
  const client = createClient({ baseUrl: config.runtimeOrigin, token: () => config.token });
  const input = raw ? JSON.parse(raw) : {};
  const result = await client.call(name as OperationName, input);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
