import type { InlineConfig } from "vite";
export declare const APPS: Record<"customer" | "ops" | "garage", { port: number; title: string }>;
export declare function appConfig(app: string): InlineConfig;
