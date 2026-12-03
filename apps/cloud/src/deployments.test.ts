import { mapDeployments, rawDeploymentList, versionHref } from "./deployments.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

{
  assertEqual(rawDeploymentList({ deployments: [{ id: "a" }, { id: "b" }] }).length, 2, "script envelope");
  assertEqual(rawDeploymentList([{ id: "a" }]).length, 1, "preview array envelope");
  assertEqual(rawDeploymentList({}).length, 0, "empty object");
}

{
  const pattern = "*-acme-web.example.workers.dev";
  const href = versionHref("023e105f-2a42-4f8b-a1c1-73f6a2a30c0f", pattern);
  assertEqual(href, "https://023e105f-acme-web.example.workers.dev/", "version URL from pattern");
  assertEqual(versionHref("not-a-uuid", pattern), null, "reject non-uuid");
}

{
  const rows = mapDeployments(
    {
      deployments: [
        {
          id: "live",
          created_on: "2026-01-02T00:00:00Z",
          source: "wrangler",
          annotations: { "workers/message": "ship it" },
          versions: [{ version_id: "023e105f-2a42-4f8b-a1c1-73f6a2a30c0f", percentage: 100 }],
        },
        {
          id: "old-split",
          created_on: "2026-01-01T00:00:00Z",
          versions: [
            { version_id: "11111111-1111-1111-1111-111111111111", percentage: 50 },
            { version_id: "22222222-2222-2222-2222-222222222222", percentage: 50 },
          ],
        },
      ],
    },
    "*-acme-web.example.workers.dev",
  );
  assertEqual(rows[0]?.current, true, "first is live");
  assertEqual(rows[1]?.current, false, "second is not live");
  assertEqual(rows[1]?.versions.length, 2, "split keeps both versions");
  assertEqual(rows[0]?.message, "ship it", "message annotation");
}

{
  const preview = mapDeployments(
    [{ id: "p1", urls: ["https://feature-login-acme-web.example.workers.dev"], versions: [] }],
    "*-acme-web.example.workers.dev",
  );
  assertEqual(preview[0]?.url, "https://feature-login-acme-web.example.workers.dev/", "preview uses deployment URL");
  assertEqual(preview[0]?.versions.length, 0, "preview row need not have worker versions");
}

console.log("deployments.test.ts ok");
