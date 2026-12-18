// Production build of every portal into dist/<app>/ (served by run.py).
import { build } from "vite";
import { APPS, appConfig } from "../vite.apps.mjs";

for (const app of Object.keys(APPS)) {
  await build({ ...appConfig(app), logLevel: "warn" });
  console.log(`built ${app} -> dist/${app}`);
}
