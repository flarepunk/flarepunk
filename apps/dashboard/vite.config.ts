import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { randomBytes } from "node:crypto";
import { defineConfig, type Plugin } from "vite";

/** One build id per build (or per dev-server start): time plus a short random suffix. Defines `__FP_BUILD__` and serves/emits `/version.json`. */
function buildVersion(): Plugin {
  const id = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
  const body = JSON.stringify({ build: id });
  return {
    name: "build-version",
    config: () => ({ define: { __FP_BUILD__: JSON.stringify(id) } }),
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== "/version.json") return next();
        res.setHeader("content-type", "application/json");
        res.setHeader("cache-control", "no-store");
        res.end(body);
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "version.json", source: body });
    },
  };
}

function localConfig(): Plugin {
  return {
    name: "local-config",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== "/config.json") return next();
        // The provisioner and the operator endpoints are proxied through this dev server, so they live on whatever
        // origin the browser used. The runtime is not proxied: the dashboard calls it at its own URL (localStorage
        // `fp-runtime-url`), so a locally running runtime needs `http://localhost:5173` in its DASHBOARD_ORIGINS.
        const origin = `http://${req.headers.host ?? "localhost:5173"}`;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            cloudOrigin: origin,
            provisionerOrigin: origin,
            accountId: "",
            // The private dev client (artifacts/ops/ids.json), redirect `http://localhost:5173/callback`.
            oauthClientId: "d14128db61ebbedca8a45db99c93b281",
            oauthScopes: "account-settings.read user-details.read zone.read d1.read d1.write queues.read queues.write workers-kv-storage.read workers-kv-storage.write workers-routes.read workers-scripts.metadata_read workers-scripts.read workers-scripts.write workers-scripts.edit workers-scripts.admin workers-tail.read workers-observability.read analytics.read workers-r2.read workers-r2.write aig.read aig.write ai.read ai.write vectorize.read vectorize.write query-cache.read query-cache.write images.read images.write pipelines.read pipelines.write browser-rendering.read browser-rendering.write email-sending.read email-sending.write email-routing-address.read email-routing-address.write email-routing-rule.read email-routing-rule.write dns.read dns.write zone-settings.read zone-settings.write bot-management.read bot-management.write zone-waf.read zone-waf.write account-rulesets.read account-rulesets.write dynamic-redirect.read dynamic-redirect.write access-app.read artifacts.read artifacts.write workers-ci.read workers-ci.write offline_access",
            oauthRedirectUri: `${origin}/callback`,
          }),
        );
      });
    },
  };
}

export default defineConfig({
  plugins: [buildVersion(), localConfig(), tailwindcss(), react()],
  server: {
    port: 5173,
    // Only the cloud Worker's routes are proxied: the provisioner, and the three operator endpoints (feedback,
    // entitlements, templates). Connect calls go to the runtime's own URL and are never proxied.
    proxy: {
      "/provision": {
        target: "http://127.0.0.1:8788",
        changeOrigin: true,
      },
      "/cloud/v1/feedback": {
        target: "http://127.0.0.1:8788",
        changeOrigin: true,
      },
      "/cloud/v1/entitlements": {
        target: "http://127.0.0.1:8788",
        changeOrigin: true,
      },
      "/cloud/v1/templates": {
        target: "http://127.0.0.1:8788",
        changeOrigin: true,
      },
    },
  },
});
