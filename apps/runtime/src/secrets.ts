import type { Env } from "./env.ts";

/** This Worker's script name. The updater re-uploads the same name, so both spell it from here. */
export const RUNTIME_SCRIPT = "flarepunk-runtime";

/** Writes one Worker secret to this script with the user's access token. Never logs the value or the request body. */
export async function putRuntimeSecret(env: Env, accessToken: string, name: string, text: string): Promise<void> {
  if (!env.CF_ACCOUNT_ID) throw new Error("cloudflare_not_configured");
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${RUNTIME_SCRIPT}/secrets`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, text, type: "secret_text" }),
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!response.ok) throw new Error("secret_write_failed");
}
