import {
  CONTRACT_HEADER,
  CONTRACT_VERSION,
  operationByName,
  pathParamNames,
  type InputOf,
  type OperationName,
  type OutputOf,
} from "@flarepunk/core";
import { bind, type BoundClient } from "./generated.ts";

export type Call = <N extends OperationName>(name: N, input: InputOf<N>) => Promise<OutputOf<N>>;

export type Client = BoundClient & { call: Call };

export function createClient(options: {
  baseUrl: string;
  credentials?: RequestCredentials;
  token?: () => Promise<string | undefined> | string | undefined;
  fetch?: typeof fetch;
}): Client {
  const call: Call = async (name, input) => {
    const operation = operationByName(name);
    if (!operation) throw new Error("unknown_operation");
    const parsed = operation.input.parse(input) as Record<string, unknown>;
    const params = new Set(pathParamNames(operation.path));
    let path = operation.path;
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (params.has(key)) path = path.replace(`:${key}`, encodeURIComponent(String(value)));
      else rest[key] = value;
    }
    let body: string | undefined;
    if (operation.method === "GET") {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(rest)) {
        if (value !== undefined) query.set(key, String(value));
      }
      const text = query.toString();
      if (text) path = `${path}?${text}`;
    } else if (Object.keys(rest).length > 0) {
      body = JSON.stringify(rest);
    }
    const headers = new Headers({
      accept: "application/json",
      [CONTRACT_HEADER]: String(CONTRACT_VERSION),
    });
    const token = options.token ? await options.token() : undefined;
    if (token) headers.set("authorization", `Bearer ${token}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await (options.fetch ?? fetch)(new URL(path, options.baseUrl), {
      method: operation.method,
      headers,
      body,
      credentials: options.credentials ?? (token ? "omit" : "include"),
    });
    const advertised = Number(response.headers.get(CONTRACT_HEADER) ?? "0");
    if (advertised && advertised < CONTRACT_VERSION) throw new Error("contract_upgrade_required");
    const payload = (await response.json()) as { error?: string };
    if (!response.ok) throw new Error(payload.error ?? "request_failed");
    return operation.output.parse(payload) as OutputOf<typeof name>;
  };
  return { call, ...bind(call) };
}
