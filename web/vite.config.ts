// `CLAIMDESK_APP=ops npx vite` runs a single portal; scripts/dev.mjs runs all three.
import { defineConfig } from "vite";
import { appConfig } from "./vite.apps.mjs";

export default defineConfig(appConfig(process.env.CLAIMDESK_APP ?? "customer"));
