import { deflateSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { mkdirSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";

export const API = "http://localhost:8000";
export const CUSTOMER = "http://localhost:3000";
export const OPS = "http://localhost:3001";
export const GARAGE = "http://localhost:3002";

export const MOBILE = { width: 390, height: 844 };
export const DESKTOP = { width: 1440, height: 900 };

export const SHOTS = process.env.SCREENSHOT_DIR ?? path.resolve(__dirname, "..", "..", "..", "docs", "screenshots");
mkdirSync(SHOTS, { recursive: true });
/**
 * Save a screenshot for docs/screenshots. Full-page captures stitch the page
 * together, so fixed and sticky bars would be painted mid-page: for those,
 * bars are put back into normal flow just for the capture.
 */
export async function shot(page: Page, name: string, fullPage = false) {
  if (fullPage) {
    await page.evaluate(() => {
      for (const el of document.querySelectorAll<HTMLElement>("body *")) {
        const pos = getComputedStyle(el).position;
        if (pos === "fixed" || pos === "sticky") { el.dataset.shotPos = pos; el.style.position = "relative"; }
      }
    });
  }
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage, animations: "disabled" });
  if (fullPage) {
    await page.evaluate(() => {
      for (const el of document.querySelectorAll<HTMLElement>("[data-shot-pos]")) { el.style.position = ""; delete el.dataset.shotPos; }
    });
  }
}

export async function resetDb(request: APIRequestContext) {
  const r = await request.post(`${API}/api/admin/reset`, { data: {} });
  if (!r.ok()) throw new Error(`reset failed: ${r.status()}`);
}

// ---- a real PNG (a scuffed silver panel with a crack) for photo uploads ----
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
const crc32 = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

export function damagePng(w = 320, h = 240): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const i = y * (w * 3 + 1) + 1 + x * 3;
      let v = 150 + Math.round(60 * Math.sin((x + y) / 40)) + Math.round(25 * (y / h));
      const crack = Math.abs(y - (h * 0.25 + x * 0.45 + 12 * Math.sin(x / 9))) < 2.2;
      const dent = (x - w * 0.62) ** 2 / 2600 + (y - h * 0.55) ** 2 / 1400 < 1;
      if (dent) v -= 45;
      if (crack) v = 35;
      raw[i] = Math.max(0, Math.min(255, v + 6));
      raw[i + 1] = Math.max(0, Math.min(255, v + 4));
      raw[i + 2] = Math.max(0, Math.min(255, v + (dent ? -10 : 14)));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** File a claim straight through the API (for setup in state tests). */
export async function fileViaApi(request: APIRequestContext, over: Record<string, unknown> = {}) {
  const r = await request.post(`${API}/api/claims`, {
    data: {
      policy_no: "MP-1006", claim_type: "accident", incident_date: "2026-12-11", garage_id: "G-01",
      description: "Scraped the left door on a pillar in a basement car park.",
      declarations: { driver_had_valid_licence: true, alcohol_involved: false, commercial_use: false, cause: "collision" },
      documents_submitted: ["RC", "DRIVING_LICENCE", "REPAIR_ESTIMATE", "PHOTOS"], estimate: [], ...over,
    },
  });
  if (r.status() !== 201) throw new Error(`file failed ${r.status()}: ${await r.text()}`);
  return (await r.json()) as { claim_id: string; status: string };
}

/** The page must never scroll sideways (a phone layout bug that hides buttons). */
export async function expectNoSidewaysScroll(page: Page) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  if (sw > cw + 1) throw new Error(`page scrolls sideways: scrollWidth ${sw} > ${cw}`);
}
