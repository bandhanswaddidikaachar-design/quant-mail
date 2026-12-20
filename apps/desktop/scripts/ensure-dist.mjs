import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(desktopDir, "splash", "index.html");
const distDir = join(desktopDir, "dist");
const target = join(distDir, "index.html");

mkdirSync(distDir, { recursive: true });

if (!existsSync(source)) {
  throw new Error(`Missing splash source: ${source}`);
}

copyFileSync(source, target);
console.log(`[ensure-dist] ${target}`);
