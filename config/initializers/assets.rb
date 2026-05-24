# Be sure to restart your server when you modify this file.

# Version of your assets, change this if you want to expire all your assets.
Rails.application.config.assets.version = "1.0"

# Propshaft has NO extension allowlist — every file under any directory on
# Rails.application.config.assets.paths is digested and publicly served.
# Three consequences we manage:
#
# 1. Per-outlet assets live alongside the outlet module at
#    `app/outlets/<outlet>/assets/<outlet>/...`. Each outlet's `assets/` directory
#    is added to the Propshaft load path; the inner `<outlet>/` namespace folder
#    becomes the URL prefix so two outlets with the same filename never collide.
#
#    Example: app/outlets/garrys_list/assets/garrys_list/images/logo.png
#      → URL: /assets/garrys_list/images/logo-<digest>.png
#
#    We add only the per-outlet `assets/` subdirectories (not `app/outlets` as
#    a whole) so Propshaft never sees the `.rb` outlet modules or `views/` ERB.
#
# 2. `app/javascript/` is on the Rails 8 default Propshaft load path and
#    contains a mix of legitimately-served files (`application.js`, `admin.js`,
#    `controllers/**`, `lib/**`, importmap-pinned) AND raw source that should
#    NEVER be served (`react/**/*.tsx`, `react/test/**`, `test_mocks/**`).
#
#    Propshaft 1.x's `config.assets.excluded_paths` only removes WHOLE load-path
#    entries by exact string match — it cannot prefix-exclude subdirectories.
#    Since Rails adds `app/javascript/` as the load path (not its subdirs),
#    there's no Propshaft config primitive that excludes `react/` while keeping
#    `application.js`. We work around this at the Rack layer:
#    `lib/block_sensitive_assets_middleware.rb` 404s URLs matching `.tsx`,
#    `.ts`, `.map`, `.manifest.json`, and the `test_mocks/` prefix under
#    `/assets/`. See that file for the full deny list.
#
# 3. esbuild source maps with embedded `sourcesContent` are disabled in prod
#    builds (`package.json` — no `--sourcemap` on `build:react`/`build:utils`).
#    The Sentry source-map upload pipeline is a P1 follow-up; until it lands
#    production stack traces are minified (same as today — Sentry never
#    actually symbolicated because no `release` is injected into sentryInit.ts).

Rails.root.glob("app/outlets/*/assets").each do |path|
  Rails.application.config.assets.paths << path
end
