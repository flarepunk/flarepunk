import {
  accountHashOf,
  flexibleFlag,
  hashFromDeliveryUrl,
  imagesBindingId,
  parseKeys,
  parseVariants,
  variantAccess,
} from "./images.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

assertEqual(imagesBindingId("IMAGES"), "IMAGES", "binding id");
assertEqual(imagesBindingId("product-images"), "product-images", "dashed id");
assertEqual(imagesBindingId("../etc"), null, "path id rejected");
assertEqual(imagesBindingId("abc?x=1"), null, "query id rejected");
assertEqual(imagesBindingId(""), null, "empty id rejected");
assertEqual(imagesBindingId(12), null, "non-string id rejected");

assertEqual(hashFromDeliveryUrl("https://imagedelivery.net/MTt4OTd0b0w5aj/107b9558-dd06-4bbd-5fef-9c2c16bb7900/public"), "MTt4OTd0b0w5aj", "hash from url");
assertEqual(hashFromDeliveryUrl("https://example.com/MTt4OTd0b0w5aj/id/public"), null, "wrong host");
assertEqual(hashFromDeliveryUrl("not a url"), null, "invalid url");

assertEqual(accountHashOf({ encrypted_id: "ZWd9g1K7_MWA" }), "ZWd9g1K7_MWA", "encrypted_id");
assertEqual(accountHashOf({ hash: "" }), null, "empty hash");

assertEqual(variantAccess(true), "public", "public variant");
assertEqual(variantAccess(false), "signed", "signed variant");
assertEqual(variantAccess(undefined), "signed", "missing signed by default");

assertEqual(flexibleFlag({ flexible_variants: true }), true, "config flag");
assertEqual(flexibleFlag({ flexibleVariants: false }), false, "camel flag");
assertEqual(flexibleFlag({}), null, "missing flag");

const variants = parseVariants({
  variants: {
    public: { id: "public", neverRequireSignedURLs: true, options: { fit: "scale-down", width: 1366, height: 768 } },
    original: { options: { fit: "scale-down" } },
  },
});
assertEqual(variants.length, 2, "two variants");
assertEqual(variants[0]?.id, "public", "public id");
assertEqual(variants[0]?.width, 1366, "public width");
assertEqual(variants[0]?.access, "public", "public access");
assertEqual(variants[1]?.id, "original", "original id");
assertEqual(variants[1]?.width, null, "original width missing");
assertEqual(variants[1]?.access, "signed", "original signed");

const keys = parseKeys({ keys: [{ name: "default", value: "secret" }, { name: "key-2026" }, { name: "" }] });
assertEqual(keys.length, 2, "two keys");
assertEqual(keys[0]?.name, "default", "default key");
assert(!("value" in keys[0]!), "signing key value stripped");

console.log("service-routes/images.test.ts ok");
