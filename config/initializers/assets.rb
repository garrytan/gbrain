# Be sure to restart your server when you modify this file.

# Version of your assets, change this if you want to expire all your assets.
Rails.application.config.assets.version = "1.0"

# Per-outlet assets live alongside the outlet module at
# `app/outlets/<outlet>/assets/<outlet>/...`. Each outlet's `assets/` directory
# is added to the Propshaft load path; the inner `<outlet>/` namespace folder
# becomes the URL prefix so two outlets with the same filename never collide.
#
# Example: app/outlets/garrys_list/assets/garrys_list/images/logo.png
#   → URL: /assets/garrys_list/images/logo-<digest>.png
#
# We add only the per-outlet `assets/` subdirectories (not `app/outlets` as a
# whole) so Propshaft never sees the `.rb` outlet modules or `views/` ERB —
# Propshaft has no extension allowlist, so anything in a load path is served.
Rails.root.glob("app/outlets/*/assets").each do |path|
  Rails.application.config.assets.paths << path
end
