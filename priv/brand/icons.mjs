// Render gbrain app/favicons from the "g" monogram. Driven by the
// Mix task — invoke it that way, not directly:
//
//     mix gbrain.brand.icons
//
// The Mix task ensures bun deps are installed and rsvg-convert is on
// PATH, then `bun run` invokes this file. Path conventions:
//
//   priv/static/branding/gbrain-mark-g.svg    source mark (committed)
//   priv/static/icons/<files>                 output assets (committed)
//
// The mark's intrinsic viewBox (-52 -126 200 200) already accounts for
// the "g" descender that drops below baseline. We wrap it in an outer
// SVG with a cream paper background and a configurable safe zone so
// the mark sits inside comfortable margins rather than edge-to-edge.
// `preserveAspectRatio="xMidYMid meet"` centers it visually within the
// safe zone without distorting the aspect ratio.

import { writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const srcPath = join(repoRoot, "priv", "static", "branding", "gbrain-mark-g.svg");
const outDir = join(repoRoot, "priv", "static", "icons");
const cacheDir = join(here, "cache");
mkdirSync(outDir, { recursive: true });
mkdirSync(cacheDir, { recursive: true });

const srcSvg = readFileSync(srcPath, "utf8");

// Pull the <path d="..."/> out of the source SVG. We re-emit our own
// outer <svg> so we can control the canvas, background, and padding.
const pathMatch = srcSvg.match(/<path\s+d="([^"]+)"/);
if (!pathMatch) {
  throw new Error("Couldn't find the monogram <path d=...> in " + srcPath);
}
const monogramPath = pathMatch[1];

// Source viewBox of the monogram. Hardcoded to match the file — if it
// ever changes, regenerate.
const SRC_VB = { x: -52, y: -126, w: 200, h: 200 };

// Cream paper background, matching --color-base-100 (oklch 96.5% 0.018 80).
// Use a hex fallback for tools that don't grok oklch (rsvg-convert is fine
// either way, but PNG metadata sticks to sRGB hex for portability).
const BG_CREAM = "#FAF3E6";
const FG_INK = "#1A1611";

// Build the wrapped SVG for a given pixel size + safe zone.
// `safeZone` is the fraction of the canvas the mark is allowed to
// occupy. 0.70 leaves a comfortable margin on each side; 0.56 is the
// maskable variant (Android crops the outer ~20%, so the mark needs to
// live well inside that crop); 0.82 is tighter, for tiny favicons
// where extra margin would erase the descender.
function wrapped({ size, safeZone, background }) {
  const inset = ((1 - safeZone) / 2) * size;
  const inner = size - inset * 2;
  const bgRect = background
    ? `<rect width="${size}" height="${size}" fill="${background}"/>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  ${bgRect}
  <svg x="${inset}" y="${inset}" width="${inner}" height="${inner}" viewBox="${SRC_VB.x} ${SRC_VB.y} ${SRC_VB.w} ${SRC_VB.h}" preserveAspectRatio="xMidYMid meet">
    <path d="${monogramPath}" fill="${FG_INK}"/>
  </svg>
</svg>
`;
}

function rasterize(svgString, outName, size) {
  const tmp = join(cacheDir, outName + ".svg.tmp");
  writeFileSync(tmp, svgString);
  execFileSync("rsvg-convert", [
    "-w", String(size),
    "-h", String(size),
    "-f", "png",
    "-o", join(outDir, outName),
    tmp,
  ]);
}

// Output catalog. `safeZone` is per-output because the right margin
// depends on context — tiny favicons want the glyph big, maskable
// wants a generous safe area, the macOS dock icon sits comfortably at
// the standard PWA padding.
const outputs = [
  { name: "favicon-16.png",         size: 16,   safeZone: 0.82, background: BG_CREAM },
  { name: "favicon-32.png",         size: 32,   safeZone: 0.82, background: BG_CREAM },
  { name: "favicon-48.png",         size: 48,   safeZone: 0.80, background: BG_CREAM },
  { name: "apple-touch-icon.png",   size: 180,  safeZone: 0.70, background: BG_CREAM },
  { name: "icon-192.png",           size: 192,  safeZone: 0.70, background: BG_CREAM },
  { name: "icon-512.png",           size: 512,  safeZone: 0.70, background: BG_CREAM },
  { name: "icon-1024.png",          size: 1024, safeZone: 0.70, background: BG_CREAM },
  { name: "icon-512-maskable.png",  size: 512,  safeZone: 0.56, background: BG_CREAM },
];

for (const o of outputs) {
  const svg = wrapped({ size: o.size, safeZone: o.safeZone, background: o.background });
  rasterize(svg, o.name, o.size);
}

console.log("Wrote:");
for (const o of outputs) {
  console.log("  priv/static/icons/" + o.name);
}
