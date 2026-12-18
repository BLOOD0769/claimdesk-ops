// Start all three portals with hot reload, each on its own port, in one process.
//   customer -> http://localhost:3000   ops -> :3001   garage -> :3002
// The API runs separately: python run.py --api
import { createServer } from "vite";
import { APPS, appConfig } from "../vite.apps.mjs";

const only = process.argv.slice(2);
const apps = only.length ? only : Object.keys(APPS);
for (const app of apps) {
  const server = await createServer(appConfig(app));
  await server.listen();
  console.log(`  ${app.padEnd(9)} http://localhost:${APPS[app].port}`);
}
