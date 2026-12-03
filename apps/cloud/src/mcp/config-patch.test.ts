import { cfD1BindingNames, patchWranglerJson } from "./config-patch.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const ids = new Map([["main-db", "uuid-1"], ["second", "uuid-2"]]);

// Comments, odd spacing, tabs and trailing commas survive byte-for-byte outside the patched value.
const messy = `// header
{
\t/* block */ "d1_databases": [
\t\t{ "binding":"A",   "database_name": "main-db", "database_id" :  "old", }, // trailing
\t\t{ "binding": "B", "database_name": "second" } // no id yet
\t],
}
`;
const messyResult = patchWranglerJson(messy, false, ids);
if (!messyResult.ok) throw new Error(messyResult.error);
assertEqual(
  messyResult.text,
  messy.replace('"old"', '"uuid-1"').replace('"database_name": "second" }', '"database_name": "second", "database_id": "uuid-2" }'),
  "values patched, everything else identical",
);
assertEqual(messyResult.bindings.map((b) => b.action).join(","), "patched,patched", "actions");

// Unmatched entries are left alone and reported.
const unmatched = patchWranglerJson('{"d1_databases":[{"binding":"X","database_name":"nope","database_id":"k"}]}', false, ids);
if (!unmatched.ok) throw new Error(unmatched.error);
assertEqual(unmatched.text, '{"d1_databases":[{"binding":"X","database_name":"nope","database_id":"k"}]}', "unmatched untouched");
assertEqual(unmatched.bindings[0]!.action, "missing", "missing");
assertEqual(unmatched.warnings.length, 1, "warning");

// previews vs top level
const both = '{"d1_databases":[{"binding":"A","database_name":"main-db","database_id":"top"}],"previews":{"d1_databases":[{"binding":"A","database_name":"main-db","database_id":"prev"}]}}';
const top = patchWranglerJson(both, false, ids);
const prev = patchWranglerJson(both, true, ids);
if (!top.ok || !prev.ok) throw new Error("parse");
assertEqual(top.text, both.replace('"top"', '"uuid-1"'), "top level only");
assertEqual(prev.text, both.replace('"prev"', '"uuid-1"'), "previews only");

// No block, invalid input
const none = patchWranglerJson('{"name":"x"}', true, ids);
if (!none.ok) throw new Error(none.error);
assertEqual(none.text, '{"name":"x"}', "no block, unchanged");
assertEqual(none.warnings.length, 1, "warns about the missing block");
// Preview with no previews block: top-level entries are reported skipped, text untouched
const topOnly = '{"d1_databases":[{"binding":"A","database_name":"main-db","database_id":"top"}]}';
const skipped = patchWranglerJson(topOnly, true, ids);
if (!skipped.ok) throw new Error(skipped.error);
assertEqual(skipped.text, topOnly, "skipped text unchanged");
assertEqual(skipped.bindings.map((b) => b.action).join(","), "skipped", "skipped action");
assertEqual(skipped.warnings.join("|"), "Preview Projects bind only the previews block; add a previews block with these bindings", "skipped warning");
const prod = patchWranglerJson(topOnly, false, ids);
assertEqual(prod.ok && prod.bindings[0]!.action, "patched", "production unaffected");

assertEqual(patchWranglerJson("{ nope", false, ids).ok, false, "invalid JSON refused");
assertEqual(patchWranglerJson("[1]", false, ids).ok, false, "non-object refused");

// A database_id that is already right is unchanged
const same = patchWranglerJson('{"d1_databases":[{"binding":"A","database_name":"main-db","database_id":"uuid-1"}]}', false, ids);
if (!same.ok) throw new Error(same.error);
assertEqual(same.bindings[0]!.action, "unchanged", "unchanged");

assertEqual(cfD1BindingNames(`bindings.d1({ name: "a" }) bindings.d1({name:'b'})`).join(","), "a,b", "cf names");

console.log("config-patch tests passed");
