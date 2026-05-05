// Render the gbrain "g" mark as 1000×1000 PNG squares on each
// brand-color background. Driven by the Mix task — invoke that way:
//
//     mix gbrain.brand.social
//
// Source mark: priv/static/branding/gbrain-mark-g.svg (committed
// alongside its rasters; produced by the same human-curated curve
// the wordmark uses, just isolated to the lowercase g).
//
// We composite that path onto a colored 1000×1000 canvas and
// rasterize via rsvg-convert. Output PNGs only — socials don't
// accept SVG.
//
// Backgrounds use the four brand surfaces from
// `assets/css/app.css`'s [data-theme="paper"] block. OKLCH triplets
// are the source of truth; culori converts to sRGB hex so the SVG
// rasterizes identically across librsvg versions (older builds
// don't grok the `oklch()` color function).

import { writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { oklch, formatHex } from "culori";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const outDir = join(repoRoot, "priv", "static", "branding");
const cacheDir = join(here, "cache");
mkdirSync(cacheDir, { recursive: true });

// Pull the path data out of the source g-mark. One <path d="..."> in
// that file; if the structure ever changes, regenerate the wordmark
// task and the parse stays trivial.
const markSvg = readFileSync(join(outDir, "gbrain-mark-g.svg"), "utf8");
const pathMatch = markSvg.match(/<path d="([^"]+)"/);
if (!pathMatch) throw new Error("couldn't find <path d=...> in gbrain-mark-g.svg");
const markPath = pathMatch[1];

// Source viewBox: -52 -126 200 200. Glyph fits in (-52..148, -126..74).
const VB_X = -52, VB_Y = -126, VB_W = 200, VB_H = 200;

const SIZE = 1000;
// 55% feels right for an avatar — enough mark to read at small
// thumbnail sizes, enough negative space to breathe.
const MARK_FRACTION = 0.55;
const SCALE = (SIZE * MARK_FRACTION) / VB_W;
// Translate so the source bbox center lands at the canvas center.
const SRC_CX = VB_X + VB_W / 2;
const SRC_CY = VB_Y + VB_H / 2;
const TX = SIZE / 2 - SRC_CX * SCALE;
const TY = SIZE / 2 - SRC_CY * SCALE;

const hex = ([l, c, h]) =>
  formatHex(oklch({ mode: "oklch", l: l / 100, c, h }));

const PAPER = hex([96.5, 0.018, 80]);
const INK = hex([22, 0.018, 50]);
const TERRACOTTA = hex([58, 0.155, 38]);
const SAGE = hex([58, 0.072, 155]);

function squareSvg({ bg, fg, label }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE} ${SIZE}" role="img" aria-label="${label}">
  <title>${label}</title>
  <rect width="${SIZE}" height="${SIZE}" fill="${bg}"/>
  <g transform="translate(${TX} ${TY}) scale(${SCALE})">
    <path d="${markPath}" fill="${fg}"/>
  </g>
</svg>
`;
}

const variants = [
  { name: "paper", bg: PAPER, fg: INK, label: "gbrain g mark on paper" },
  { name: "ink", bg: INK, fg: PAPER, label: "gbrain g mark on ink" },
  { name: "terracotta", bg: TERRACOTTA, fg: PAPER, label: "gbrain g mark on terracotta" },
  { name: "sage", bg: SAGE, fg: PAPER, label: "gbrain g mark on sage" },
];

console.log("Wrote:");
for (const v of variants) {
  const outName = `gbrain-social-${v.name}.png`;
  const tmp = join(cacheDir, outName + ".svg.tmp");
  writeFileSync(tmp, squareSvg(v));
  execFileSync("rsvg-convert", [
    "-w", String(SIZE),
    "-h", String(SIZE),
    "-f", "png",
    "-o", join(outDir, outName),
    tmp,
  ]);
  console.log(`  priv/static/branding/${outName}  (${SIZE}×${SIZE}, bg=${v.bg})`);
}
