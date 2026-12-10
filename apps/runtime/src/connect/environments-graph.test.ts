import { environmentSiblings } from "./environments.ts";
import { isExcludedScript } from "./scan.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

{
  const siblings = environmentSiblings(
    {
      status: "ok",
      environments: [
        { scriptName: "acme-web", environmentName: "production", isDefault: true },
        { scriptName: "acme-web-preview", environmentName: "preview", isDefault: false },
        { scriptName: "qa-box", environmentName: "qa", isDefault: false },
      ],
    },
    "acme-web",
  );
  assertEqual(isExcludedScript("acme-web-preview", [], siblings), true, "tagged environment sibling is excluded");
  assertEqual(isExcludedScript("qa-box", [], siblings), true, "sibling is excluded regardless of its name");
  assertEqual(isExcludedScript("acme-web", [], siblings), false, "primary stays");
  assertEqual(isExcludedScript("acme-web-staging", [], siblings), false, "untagged look-alike name stays");
  assertEqual(isExcludedScript("feature-login", [], siblings), false, "names alone never exclude");
  assertEqual(isExcludedScript("anything", ["cf:preview"], siblings), true, "cf:preview tag excludes");
}

{
  const fromEnvView = environmentSiblings(
    {
      status: "ok",
      environments: [
        { scriptName: "acme-web", environmentName: "production", isDefault: true },
        { scriptName: "acme-web-preview", environmentName: "preview", isDefault: false },
      ],
    },
    "acme-web-preview",
  );
  assertEqual(fromEnvView.has("acme-web"), true, "viewing an environment hides production from its graph");
  assertEqual(environmentSiblings({ status: "unavailable", environments: [] }, "acme-web").size, 0, "unavailable list excludes nothing");
}

console.log("environments-graph.test.ts ok");
