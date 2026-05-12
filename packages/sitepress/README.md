# Sitepress

> Folder-of-files → navigable site, for Elixir / Phoenix / Plug.

Sitepress treats a directory of files as the source of truth for a
site. Drop a `.md` page into the folder and it shows up; drop a
`.png` next to it and it serves as an asset with the right
content-type. Frontmatter is structured metadata, the body is prose,
the filename is the slug. The web framework asks Sitepress for
pages by URL and gets back a struct with everything pre-rendered.

Loose inspiration from [Sitepress for Ruby](https://sitepress.cc/),
but native to Elixir — macros, compile-time inventory via
`@external_resource`, struct-backed pages, plug-friendly serving.
Same mental model, different machine.

## What works today

```elixir
defmodule MyApp.BlogSite do
  use Sitepress.Site, root: "priv/content/blog"
end

# Inventory queries — all O(n) over a compile-time list.
MyApp.BlogSite.pages()
MyApp.BlogSite.get("/hello-world")
MyApp.BlogSite.children("/")          # direct children
MyApp.BlogSite.siblings("/hello-world")
MyApp.BlogSite.parent("/hello-world")
```

Each `Sitepress.Page` is either:

- **`:markdown`** — frontmatter parsed (YAML subset), body rendered to
  HTML via Earmark at compile time, `body_md` kept as well so a route
  can serve raw markdown.
- **`:asset`** — bytes loaded as-is, `content_type` detected via
  `MIME.from_path/1`.

URL paths use leading slashes; `index.md` collapses to its parent
directory's URL path (`/foo/index.md` → `/foo`; the top-level
`index.md` → `/`).

## The roadmap

Sitepress's Ruby ancestor does a lot more than what's here. We're
building toward the same surface, idiomatically. Listed in rough
priority order.

### Content kinds + metadata extractors

Right now Sitepress understands two file kinds (markdown and "everything
else as bytes"). The full picture: every supported file type has a
recognizer + metadata extractor, and pages expose typed metadata via
their struct.

- **Markdown (`.md`, `.markdown`)** — frontmatter (YAML subset today;
  full YAML + TOML + JSON ahead). Earmark rendering with pluggable
  extensions (link auto-resolution, footnote support, custom AST
  walkers).
- **HTML (`.html`, `.htm`)** — frontmatter from a leading
  `<!-- --- ... --- -->` comment or a `<meta>` block. Body passed
  through with optional sanitization.
- **Images (`.png`, `.jpg`, `.webp`, `.avif`, `.gif`)** — EXIF
  metadata (camera, lens, GPS, capture time, dimensions, orientation,
  color profile). Dimensions and orientation auto-applied at render
  time so templates can emit `<img width height>` without manual
  measuring.
- **Video (`.mp4`, `.mov`, `.webm`)** — duration, codec, container,
  dimensions, frame rate, audio tracks. Probably via an `ffprobe`
  shell-out wrapped in a behaviour so callers can substitute a
  different probe (or a stub in tests).
- **Audio (`.mp3`, `.flac`, `.m4a`, `.opus`)** — ID3 / Vorbis tags,
  duration, bitrate. Useful for podcasts + audio docs.
- **PDF (`.pdf`)** — title, author, subject, keywords, page count;
  optionally a thumbnail of the first page generated at compile time.
- **JSON / TOML / YAML (`.json`, `.toml`, `.yml`)** — data files
  exposed as the page's body (a map), so a Site can hold structured
  data alongside prose.

The extractor surface is a behaviour — each file kind is a module
implementing `recognize?/1` + `extract/1`. Out-of-tree extractors
plug in via config.

### Multi-format rendering + content negotiation

Every page can have multiple representations: rendered HTML,
JSON-LD, plain text, raw source. The route serves the right one
based on `Accept` header or URL suffix. Today the docs site already
does `.md` ↔ HTML; the abstraction generalizes to RSS for
collections, JSON-LD for SEO, OpenGraph for previews.

### Site traversal API

- `ancestors/1` (parents up to root)
- `descendants/1` (everything under a path)
- `next/1` and `prev/1` (within the section's display order)
- `collect_by/2` — group pages by any field or frontmatter key:
  `collect_by(:tag)` for tags, `collect_by(fn p -> Date.year(p.date)
  end)` for archives.

All compile-time-computed, no runtime indexing.

### Phoenix-native plug

```elixir
forward "/docs/brain", Sitepress.Plug,
  site: MyApp.BrainDocs,
  layout: {MyAppWeb.Layouts, :marketing}
```

Drop in to a Phoenix router and the plug handles GET requests for
every URL under the mount, dispatches markdown vs asset, applies the
layout, sets cache headers based on `etag` (compile-time hash of the
file). No controller required.

### Auto-resolution of relative links

Markdown author writes `[Tools](tools)` from `index.md`; Sitepress
rewrites the rendered `<a href>` to the page's site-local absolute
URL (`/tools`) at compile time, and the plug prepends the mount
(`/docs/brain/tools`) at serve time. Markdown stays mount-agnostic.

Today this is enforced by a link-walker test in the consumer; the
fix should live inside Sitepress.

### Sitemap + feeds

`Sitepress.Sitemap.xml(site)` returns the XML; route it and Google
crawls. Same for `Sitepress.Feed.atom(site)` and `.rss(site)`.

### Build-time hooks

Hook into compile to:

- Generate thumbnails for images (resized variants for responsive
  `<img srcset>`).
- Render LaTeX math expressions (via KaTeX or Mathjax CLI shell-outs).
- Optimize SVGs.
- Compress images with [imageoptim](https://imageoptim.com/) /
  [oxipng](https://github.com/shssoichiro/oxipng).

Hooks run once per file edit (the existing `@external_resource`
mechanism), so build time only pays for changed files.

### LiveView affordances

A small `<.sitepress_link page={@page} variant={:next}>` component
that resolves a page reference into a `~p`-style link with the right
mount, hover preview, etc. Optional — direct struct access is fine
too.

## Design principles

- **Compile-time, not runtime.** Files turn into structs at module
  compile. `@external_resource` invalidates the BEAM when files
  change, so dev edits feel live without any runtime filesystem
  watching.
- **No global registry.** Each `use Sitepress.Site` is independent.
  Multiple sites coexist without coordination; you can mount them at
  different URL prefixes in the same Phoenix app.
- **Plug-friendly, controller-friendly.** The Site module is a pure
  data API. How you serve it (a controller, a forwarded plug, a
  LiveView dispatcher) is the consumer's choice.
- **Typed surface.** Every page is a `%Sitepress.Page{}`. Pattern
  match on `kind`, dispatch on extension, read frontmatter as a map.
  No string-keyed dictionaries leaking through the API.
- **Native Elixir composition.** The traversal API returns plain
  lists (and, where it pays to be lazy, `Stream`s). Pagination is
  `Site.pages() |> Enum.take(10)`. Filtering is
  `Site.pages() |> Enum.filter(&match?(%{kind: :markdown}, &1))`.
  Recursive walks like `descendants/1` will return a `Stream` so
  callers can `Stream.take_while/2` without materializing the whole
  tree. We expose data, not iterator state — the consumer's `Enum` /
  `Stream` pipeline is the iterator.

## Status

`packages/sitepress/` lives inside the gbrain monorepo because it's
the first consumer (the `/docs/brain/*` customer-facing site). It's
shaped like a publishable Hex package — own `mix.exs`, own tests,
no gbrain coupling — so the moment we decide to publish, the change
is "fill in package metadata and `mix hex.publish`."
