# priv/brand — brand asset generators

The wordmark and font-face block under `priv/static/branding/` and
`priv/static/fonts/` are committed artifacts. This folder is the
*regenerator*, not the runtime.

Three entrypoints, all Mix tasks (don't invoke the JS directly):

```
mix gbrain.brand.wordmark   # SVG paths + PNG raster from Fraunces VF
mix gbrain.brand.social     # 1000×1000 PNG squares of the g mark on each brand surface
mix gbrain.brand.fonts      # WOFF2s + @font-face block from Google Fonts
```

## Layout

```
priv/brand/
├── README.md         this file
├── package.json      bun deps (fontkit, culori)
├── bun.lock          committed for reproducible installs
├── wordmark.mjs      glyph→path renderer (invoked by the wordmark task)
├── social.mjs        1000×1000 social-square renderer (invoked by the social task)
└── cache/            source TTFs + scratch — gitignored
```

The Mix tasks live at `lib/mix/tasks/gbrain.brand.{wordmark,social,fonts}.ex`.

## Why the wordmark needs Node

Variable-font shaping (Fraunces' `opsz`/`SOFT`/`WONK` axes) needs
HarfBuzz, and there is no Elixir binding. The wordmark task wraps a
small `wordmark.mjs` that calls fontkit + rsvg-convert. The font task
is pure Elixir — it's only HTTP + regex.

Requires `bun` and `rsvg-convert` on PATH.

## When to re-run

- **Wordmark**: after editing the typography rules in
  `assets/css/app.css` (the `.display` opsz/SOFT/WONK or letter-spacing)
  so the SVG paths stay in sync with the live site's headings.

- **Social**: after editing the brand-color tokens in
  `assets/css/app.css` (paper / ink / terracotta / sage), or after
  regenerating the source g-mark SVG.

- **Fonts**: after adding a font family or subset to the Google Fonts
  request in `gbrain.brand.fonts.ex`.

Neither runs at build time, in CI, or on deploy. The artifacts ship
inside the release.
