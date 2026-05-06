# Multi-site Sitepress registry. One Sitepress::Site per content tree:
#
# 1. Admin documentation — internal docs at /admin/docs.
# 2. Each outlet's static-pages tree — terms, privacy, about, etc.
#    rooted under app/outlets/<outlet>/pages/. Outlets without a pages
#    directory contribute nothing (and `outlet.site` returns nil).
#
# Outlet sites are looked up by root_path from `Outlets::Hosted#site`
# at request time — the controller picks the right site based on the
# host-resolved current outlet, so two outlets can both expose /terms
# and they resolve independently.
Sitepress.sites << Sitepress::Site.new(
  root_path: Rails.root.join("app/content/admin")
)

# Outlet sites must register after autoloading is set up — `Outlets::Hosted`
# is autoloaded and isn't reachable from a plain initializer body.
# `to_prepare` fires post-autoload AND re-fires on dev reloads, so the
# `any? { |s| s.root_path == ... }` guard keeps it idempotent across reloads.
Rails.application.config.to_prepare do
  Outlets::Hosted.all.each do |outlet|
    next unless outlet.pages_path.exist?
    next if Sitepress.sites.any? { |s| s.root_path == outlet.site_root_path }
    Sitepress.sites << Sitepress::Site.new(root_path: outlet.site_root_path)
  end
end
