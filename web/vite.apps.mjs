// One place that knows the three portals: where each lives, which port it
// owns, and where its build goes. Used by vite.config.ts, scripts/dev.mjs
// and scripts/build.mjs so the ports can never disagree.
import { fileURLToPath } from "node:url";
import path from "node:path";
import react from "@vitejs/plugin-react";

const here = path.dirname(fileURLToPath(import.meta.url));

export const APPS = {
  customer: { port: 3000, title: "ClaimDesk" },
  ops: { port: 3001, title: "ClaimDesk Ops" },
  garage: { port: 3002, title: "ClaimDesk Garage" },
};

export function appConfig(app) {
  if (!APPS[app]) throw new Error(`Unknown app "${app}". Use one of: ${Object.keys(APPS).join(", ")}`);
  return {
    configFile: false,
    root: path.join(here, "src", app),
    envDir: here,
    publicDir: false,
    // One dependency cache per portal: three dev servers sharing one dir
    // race on the optimizer's rename (EPERM on Windows).
    cacheDir: path.join(here, "node_modules", ".vite", app),
    plugins: [react()],
    resolve: { alias: { "@shared": path.join(here, "src", "shared") } },
    server: { port: APPS[app].port, strictPort: true, host: "localhost" },
    preview: { port: APPS[app].port, strictPort: true, host: "localhost" },
    build: {
      outDir: path.join(here, "dist", app),
      emptyOutDir: true,
      sourcemap: true,
    },
  };
}
