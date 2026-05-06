# frozen_string_literal: true

# Serves static pages from the current outlet's Sitepress site.
#
# Mounted both at the catch-all `sitepress_pages` route AND at the
# pre-existing named routes (terms, privacy, accessibility, about_us,
# state_privacy) so existing route helpers (`terms_path`, etc.) keep
# working — the only thing that changed is what they resolve through.
#
# Per-outlet site selection is dynamic: `Sitepress::SitePages` reads the
# active site via the `site` reader, which we override to return
# `Current.outlet&.site`. That makes /terms on garryslist.org serve
# `app/outlets/garrys_list/pages/terms.html.erb`, and /terms on
# root.ycombinator.com return 404 because RA's pages tree doesn't
# include that file.
class Outlet::StaticPagesController < Outlet::BaseController
  include Sitepress::SitePages

  allow_unauthenticated_access
  before_action :require_outlet_site
  before_action :prepend_outlet_pages_view_path
  before_action :set_page_title, only: :show

  # Override the Sitepress concern's class-level `site` reader with an
  # instance method that resolves per-request from Current.outlet. Views
  # see this through `helper_method :site` declared by SitePages.
  def site
    Current.outlet&.site
  end

  # Cleaner than the SitePages default (which raises ActionController::
  # RoutingError → debug page in dev). Returning 404 keeps tests
  # straightforward and matches the "this URL doesn't exist on this
  # outlet" semantics.
  def resource_not_found(_e)
    head :not_found
  end

  private

  def require_outlet_site
    head :not_found unless Current.outlet&.site
  end

  # Make Sitepress's layout + partial lookups find files inside the
  # outlet's pages tree. SitePages does this in its `self.site=` setter,
  # but that path only fires when site is class-assigned at boot. Our
  # site is per-request, so we prepend the view path explicitly.
  def prepend_outlet_pages_view_path
    return unless Current.outlet&.pages_path&.exist?
    prepend_view_path Current.outlet.pages_path.to_s
  end

  # Bridge each Sitepress page's frontmatter `title:` field into the
  # layout's `<title>` chain. Without this, every static page rendered
  # the outlet's site_name as its <title>, losing per-page context for
  # browser tabs, SEO, and social-share previews. The layout reads
  # `@page_title` ahead of `outlet.site_name` in its title fallback.
  #
  # Format: "Page Title | Outlet Name". Silently bails if the page
  # isn't in the site's tree (the show action will return 404) or the
  # page has no title in frontmatter.
  #
  # Direct resource lookup (not Sitepress's `current_page`) because
  # `current_page` proved unreliable when called from a before_action
  # — it depends on state established inside the show action. The
  # request_path we look up matches what Sitepress's router uses (with
  # leading slash; params[:resource_path] arrives without one).
  def set_page_title
    return unless site && params[:resource_path]
    request_path = "/#{params[:resource_path]}"
    page = site.resources.find { |r| r.request_path == request_path }
    return unless page
    title = page_data_title(page)
    return if title.blank?
    @page_title = "#{title} | #{Current.outlet.site_name}"
  end

  # `page.data` may be a Hashie::Mash-shaped struct (most Sitepress
  # versions) OR a plain Hash. Try both shapes.
  def page_data_title(page)
    data = page.data
    return nil unless data
    return data.title if data.respond_to?(:title)
    return data["title"] if data.respond_to?(:[])
    nil
  end
end
