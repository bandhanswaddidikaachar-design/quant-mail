import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = resolve(desktopDir, "..", "web", "public");
const iconsDir = join(desktopDir, "src-tauri", "icons");

const sourcePng = join(publicDir, "icon-512.png");
const sourceIco = join(publicDir, "favicon.ico");

mkdirSync(iconsDir, { recursive: true });

// Fallback icon set copied from the web app's real icon-512.png.
// `pnpm exec tauri icon ../web/public/icon-512.png` generates the fully
// resized cross-platform set (including multi-size .ico and .icns) in CI.
for (const name of ["icon.png", "32x32.png", "128x128.png", "128x128@2x.png"]) {
  copyFileSync(sourcePng, join(iconsDir, name));
}

try {
  copyFileSync(sourceIco, join(iconsDir, "icon.ico"));
} catch {
  console.warn("[gen-icons] apps/web/public/favicon.ico not found; skipping icon.ico");
}

// Minimal valid ICNS container (ic09 = 512x512 PNG payload) so macOS bundling
// has a real icon even before `tauri icon` regenerates the full set.
try {
  const png = readFileSync(sourcePng);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write("ic09", 0, "ascii");
  chunkHeader.writeUInt32BE(png.length + 8, 4);
  const totalLength = 8 + chunkHeader.length + png.length;
  const header = Buffer.alloc(8);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(totalLength, 4);
  writeFileSync(join(iconsDir, "icon.icns"), Buffer.concat([header, chunkHeader, png]));
} catch (error) {
  console.warn("[gen-icons] could not write icon.icns fallback:", error);
}

console.log(`[gen-icons] wrote fallback icons to ${iconsDir}`);
