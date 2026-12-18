import { defineConfig, devices } from "@playwright/test";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The suite resets the shared SQLite database through POST /api/admin/reset,
// exactly like the Python checks do. It runs the API WITHOUT a Gemini key
// (GEMINI_API_KEY="" overrides .env) to prove the manual workflows stand alone.
const root = path.resolve(__dirname, "..");
const venv = process.platform === "win32"
  ? path.join(root, ".venv", "Scripts", "python.exe")
  : path.join(root, ".venv", "bin", "python");
const python = process.env.PYTHON || (existsSync(venv) ? `"${venv}"` : "python");

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: { ...devices["Desktop Chrome"], trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: [
    {
      command: `${python} -m uvicorn server:app --app-dir backend --port 8000`,
      cwd: root,
      url: "http://localhost:8000/api/health",
      reuseExistingServer: true,
      env: { GEMINI_API_KEY: "", CLAIMDESK_SLA_INTERVAL: "0" },
      timeout: 60_000,
    },
    {
      command: "node scripts/dev.mjs",
      url: "http://localhost:3002",
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
});
