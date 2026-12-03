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
        // Cloud and connect are proxied through this dev server, so both live on whatever origin the browser used.
        const origin = `http://${req.headers.host ?? "localhost:5173"}`;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ cloudOrigin: origin, connectOrigin: origin, accountId: "" }));
      });
    },
  };
}

export default defineConfig({
  plugins: [buildVersion(), localConfig(), tailwindcss(), react()],
  server: {
    port: 5173,
    proxy: {
      "/cloud": {
        target: "http://127.0.0.1:8788",
        changeOrigin: true,
        ws: true,
      },
      "/connect/v1": {
        target: "http://127.0.0.1:8789",
        changeOrigin: true,
      },
    },
  },
});
