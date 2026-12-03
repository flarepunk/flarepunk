import { accessLabel, bucketName, encodedObjectPath, metricsBucketName, objectKey, parentPrefix, publicObjectUrl } from "./r2.ts";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(bucketName("acme-assets"), "acme-assets", "bucket");
assertEqual(bucketName("a"), null, "short bucket");
assertEqual(bucketName("../secret"), null, "bucket traversal");
assertEqual(objectKey("images/products/a.jpg"), "images/products/a.jpg", "key");
assertEqual(objectKey("a\0b"), null, "nul key");
assertEqual(encodedObjectPath("acct", "acme-assets", "images/a b.jpg").endsWith("/objects/images/a%20b.jpg"), true, "slash stays literal");
assertEqual(parentPrefix("images/products/"), "images/", "parent");
assertEqual(parentPrefix("images/"), "", "root parent");
assertEqual(parentPrefix(""), null, "no parent");
assertEqual(metricsBucketName("eu", "assets"), "eu_assets", "eu metrics name");
assertEqual(metricsBucketName("default", "assets"), "assets", "default metrics name");
assertEqual(accessLabel(true, true), "Custom domain", "custom wins");
assertEqual(accessLabel(false, true), "r2.dev URL", "managed");
assertEqual(publicObjectUrl("cdn.acme.dev", "images/a b.jpg"), "https://cdn.acme.dev/images/a%20b.jpg", "public url");
assertEqual(publicObjectUrl("bad host", "a"), null, "bad host");

console.log("r2 tests passed");
