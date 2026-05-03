// Regenerate the gbrain wordmark assets from the Fraunces variable font.
//
//   bun scripts/branding/generate.mjs
//
// Outputs go to priv/static/branding/. The TTF lives under tmp/branding/
// (gitignored) — re-download from
// https://github.com/google/fonts/tree/main/ofl/fraunces if missing.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import * as fontkit from "fontkit";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const outDir = join(repoRoot, "priv", "static", "branding");
mkdirSync(outDir, { recursive: true });

const fontPath = join(repoRoot, "tmp", "branding", "Fraunces.ttf");
const font = fontkit.openSync(fontPath);

// Match the .display CSS variant from assets/css/app.css:138 —
// opsz 144, SOFT 30, WONK 0, regular weight.
const instance = font.getVariation({ opsz: 144, SOFT: 30, WONK: 0, wght: 400 });

const TEXT = "gbrain";
const FONT_SIZE = 200; // SVG units

const run = instance.layout(TEXT);
const scale = FONT_SIZE / instance.unitsPerEm;
// CSS letter-spacing: -0.02em on the .display class. 1em = font-size.
const letterSpacing = -0.02 * FONT_SIZE;

let cursor = 0;
let pathParts = [];
for (let i = 0; i < run.glyphs.length; i++) {
  const glyph = run.glyphs[i];
  const pos = run.positions[i];
  const path = glyph.path
    .scale(scale, -scale)
    .translate(cursor + pos.xOffset * scale, -pos.yOffset * scale);
  if (path.commands.length > 0) pathParts.push(path.toSVG());
  cursor += pos.xAdvance * scale + letterSpacing;
}

// Bounding box: tight around the rendered glyphs so the SVG has no
// dead space. Compute by walking the path commands.
function bboxOf(commands) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of commands) {
    const args = c.args;
    for (let i = 0; i < args.length; i += 2) {
      const x = args[i], y = args[i + 1];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  return { minX, minY, maxX, maxY };
}

let cursor2 = 0;
let allCommands = [];
for (let i = 0; i < run.glyphs.length; i++) {
  const glyph = run.glyphs[i];
  const pos = run.positions[i];
  const path = glyph.path
    .scale(scale, -scale)
    .translate(cursor2 + pos.xOffset * scale, -pos.yOffset * scale);
  allCommands.push(...path.commands);
  cursor2 += pos.xAdvance * scale + letterSpacing;
}

const bbox = bboxOf(allCommands);
const padX = 4;
const padY = 4;
const vbX = Math.floor(bbox.minX - padX);
const vbY = Math.floor(bbox.minY - padY);
const vbW = Math.ceil(bbox.maxX - bbox.minX + padX * 2);
const vbH = Math.ceil(bbox.maxY - bbox.minY + padY * 2);

function svg({ fill }) {
  const path = pathParts.join(" ");
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" role="img" aria-label="gbrain">
  <title>gbrain</title>
  <path d="${path}" fill="${fill}"/>
</svg>
`;
}

const darkSvg = svg({ fill: "#1a1611" }); // matches --text-ink (oklch 22% 0.018 50)
const lightSvg = svg({ fill: "#f7f1e3" }); // matches --text-cream (oklch 96.5% 0.018 80)

writeFileSync(join(outDir, "gbrain-wordmark.svg"), darkSvg);
writeFileSync(join(outDir, "gbrain-wordmark-light.svg"), lightSvg);

// Rasterize via rsvg-convert. 2400px wide is plenty for retina decks +
// social headers; 800px is a sensible web-friendly default.
function rasterize(srcSvg, outName, width) {
  const tmp = join(repoRoot, "tmp", "branding", outName + ".svg.tmp");
  writeFileSync(tmp, srcSvg);
  execFileSync("rsvg-convert", [
    "-w", String(width),
    "-f", "png",
    "-o", join(outDir, outName),
    tmp,
  ]);
}

rasterize(darkSvg, "gbrain-wordmark.png", 2400);
rasterize(darkSvg, "gbrain-wordmark@1x.png", 800);
rasterize(lightSvg, "gbrain-wordmark-light.png", 2400);

console.log("Wrote:");
for (const f of [
  "gbrain-wordmark.svg",
  "gbrain-wordmark-light.svg",
  "gbrain-wordmark.png",
  "gbrain-wordmark@1x.png",
  "gbrain-wordmark-light.png",
]) console.log("  priv/static/branding/" + f);
