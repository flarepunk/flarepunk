import { attachTasks, bindingId, hourBars, mergeModels, stripPrefix } from "./ai.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(bindingId("AI"), "AI", "binding variable");
assertEqual(bindingId(" WORKERS_AI "), "WORKERS_AI", "binding variable trimmed");
assertEqual(bindingId("AI/../x"), null, "slash rejected");
assertEqual(bindingId("AI?x=1"), null, "query rejected");
assertEqual(bindingId("1AI"), null, "leading digit rejected");
assertEqual(bindingId(""), null, "empty rejected");
assertEqual(bindingId(7), null, "non-string rejected");

const end = new Date("2026-11-16T18:00:00.000Z");
const bars = hourBars(
  [
    { hour: "2026-11-16T18:00:00.000Z", value: 5 },
    { hour: "2026-11-16T17:10:00.000Z", value: 2 },
    { hour: "2026-11-15T19:00:00.000Z", value: 9 },
    { hour: "2026-11-10T19:00:00.000Z", value: 100 },
    { hour: "not-a-date", value: 4 },
  ],
  end,
);
assertEqual(bars.length, 24, "24 hourly buckets");
assertEqual(bars[23], 5, "current hour");
assertEqual(bars[22], 2, "previous hour");
assertEqual(bars[0], 9, "24h ago hour");
assert(bars.slice(1, 22).every((value) => value === 0), "out-of-window hours stay empty");

const merged = mergeModels([
  { count: 10, sum: { totalNeurons: 100 }, dimensions: { modelId: "@cf/meta/llama-3.1-8b-instruct" } },
  { count: 4, sum: { totalNeurons: 40 }, dimensions: { modelId: "@cf/meta/llama-3.1-8b-instruct" } },
  { count: 6, sum: { totalNeurons: 600 }, dimensions: { modelId: "@cf/black-forest-labs/flux-1-schnell" } },
  { count: 3, sum: { totalNeurons: 30 }, dimensions: {} },
]);
assertEqual(merged.length, 2, "rows merge per model and drop missing ids");
assertEqual(merged[0].id, "@cf/meta/llama-3.1-8b-instruct", "busiest model first");
assertEqual(merged[0].requests, 14, "requests summed per model");
assertEqual(merged[0].neurons, 140, "neurons summed per model");
assertEqual(merged[1].neurons, 600, "second model kept separate");

assertEqual(stripPrefix("@cf/meta/llama-3.1-8b-instruct"), "meta/llama-3.1-8b-instruct", "catalog prefix stripped");
assertEqual(stripPrefix("meta/llama-3.1-8b-instruct"), "meta/llama-3.1-8b-instruct", "unprefixed id unchanged");

const catalog = new Map([["@cf/meta/llama-3.1-8b-instruct", "Text Generation"]]);
const withTasks = attachTasks(merged, catalog);
assertEqual(withTasks[0].task, "Text Generation", "task matched by catalog name");
assertEqual(withTasks[1].task, null, "unknown model has no task");

const bareCatalog = new Map([["meta/llama-3.1-8b-instruct", "Text Generation"]]);
assertEqual(attachTasks(merged, bareCatalog)[0].task, "Text Generation", "task matched without @cf/ prefix");
assertEqual(attachTasks(merged, null)[0].task, null, "missing catalog leaves tasks unknown");

console.log("service-routes/ai.test.ts ok");
