/// <reference types="vite/client" />

/** Build id injected by the `buildVersion()` plugin in vite.config.ts. */
declare const __FP_BUILD__: string;
/** Release version (`X.Y.Z`) from FP_VERSION or the newest `v*` git tag; "" when neither is known. */
declare const __FP_VERSION__: string;
