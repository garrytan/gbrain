// Render the gbrain wordmark to SVG (paths) + PNG. Driven by the
// Mix task — invoke it that way, not directly:
//
//     mix gbrain.brand.wordmark
//
// The Mix task ensures Fraunces.ttf is in the cache and bun deps are
// installed, then `bun run` invokes this file. Path conventions:
//
//   priv/brand/cache/Fraunces.ttf      source font (gitignored)
//   priv/static/branding/<files>       output assets (committed)

import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import * as fontkit from "fontkit";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const outDir = join(repoRoot, "priv", "static", "branding");
const cacheDir = join(here, "cache");
mkdirSync(outDir, { recursive: true });
mkdirSync(cacheDir, { recursive: true });

const fontPath = join(cacheDir, "Fraunces.ttf");
const font = fontkit.openSync(fontPath);

// Match the .display CSS variant from assets/css/app.css —
// opsz 144, SOFT 30, WONK 0, regular weight.
const instance = font.getVariation({ opsz: 144, SOFT: 30, WONK: 0, wght: 400 });

const TEXT = "gbrain";
const FONT_SIZE = 200; // SVG units

const run = instance.layout(TEXT);
const scale = FONT_SIZE / instance.unitsPerEm;
// CSS letter-spacing: -0.02em on the .display class. 1em = font-size.
const letterSpacing = -0.02 * FONT_SIZE;

let cursor = 0;
const pathParts = [];
const allCommands = [];
for (let i = 0; i < run.glyphs.length; i++) {
  const glyph = run.glyphs[i];
  const pos = run.positions[i];
  const path = glyph.path
    .scale(scale, -scale)
    .translate(cursor + pos.xOffset * scale, -pos.yOffset * scale);
  if (path.commands.length > 0) pathParts.push(path.toSVG());
  allCommands.push(...path.commands);
  cursor += pos.xAdvance * scale + letterSpacing;
}

// Tight bounding box around the rendered glyphs.
let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
for (const c of allCommands) {
  for (let i = 0; i < c.args.length; i += 2) {
    const x = c.args[i], y = c.args[i + 1];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
}
const pad = 4;
const vbX = Math.floor(minX - pad);
const vbY = Math.floor(minY - pad);
const vbW = Math.ceil(maxX - minX + pad * 2);
const vbH = Math.ceil(maxY - minY + pad * 2);

function svg({ fill }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" role="img" aria-label="gbrain">
  <title>gbrain</title>
  <path d="${pathParts.join(" ")}" fill="${fill}"/>
</svg>
`;
}

const darkSvg = svg({ fill: "#1a1611" }); // matches --text-ink (oklch 22% 0.018 50)
const lightSvg = svg({ fill: "#f7f1e3" }); // matches --text-cream (oklch 96.5% 0.018 80)

writeFileSync(join(outDir, "gbrain-wordmark.svg"), darkSvg);
writeFileSync(join(outDir, "gbrain-wordmark-light.svg"), lightSvg);

// Rasterize via rsvg-convert. 2400px wide covers retina decks + social
// headers; 800px is a web-friendly default.
function rasterize(srcSvg, outName, width) {
  const tmp = join(cacheDir, outName + ".svg.tmp");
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
