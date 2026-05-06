# frozen_string_literal: true

# Shared behavior for outlet modules.
#
# `include Outlets::Hosted` at the top of each outlet module.
# `extend(mod)` promotes instance methods to module methods.
#
# Pattern: https://beautifulruby.com/code/framework-detection
#
# ┌────────────────────────────────────────────────────────────┐
# │  Outlets::Hosted.for_host("garryslist.org")                │
# │    → scans app/outlets/*.rb, loads each, matches on .host  │
# │    → returns Outlets::GarrysList module                     │
# │    → fallback: Outlets::GarrysList for unknown hosts        │
# └────────────────────────────────────────────────────────────┘
module Outlets::Hosted
  def self.included(mod)
    mod.extend(mod)
  end

  # All registered outlets. Memoized — outlet modules are fixed at boot
  # (eager-loaded in production, autoloaded once in dev). Files in
  # app/outlets/ that aren't an outlet (shared concerns, services) MUST
  # be listed here, otherwise Outlets::Hosted.for_host will try to call
  # `.host` on them and crash. (Long-term: replace this directory scan
  # with an explicit registry.)
  #
  # The directory scan only looks at top-level *.rb — gates/ is a
  # subdirectory of strategy classes (Outlets::Gates::*) and not seen
  # by this scan, so it does NOT need to be listed here.
  NON_OUTLET_FILES = %w[hosted page_cache comments mailing_list_cta legal].freeze

  def self.all
    @all ||= Dir[File.expand_path("*.rb", __dir__)].filter_map do |file|
      basename = File.basename(file, ".rb")
      next if NON_OUTLET_FILES.include?(basename)
      "Outlets::#{basename.camelize}".constantize
    end
  end

  def self.for_host(hostname)
    all.find { |o| o.host == hostname } || Outlets::GarrysList
  end

  def self.for_outlet(key)
    all.find { |o| o.outlet_key == key } || Outlets::GarrysList
  end

  # ── Shared behavior ───────────────────────────────────────

  def outlet_key  = name.demodulize
  def base_url    = "https://#{host}"
  def feature?(f) = features.include?(f.to_s)
  def view_path   = nil

  # Bridge from Outlet (config module) to its Newsroom (AR row). The
  # Newsroom row carries the FK that every Post/Story/Channel filters by.
  #
  # NOT memoized at the module level. A module ivar would survive across
  # requests, test transactions, and dev reloads — masking stale data and
  # producing tests that pass only because fixtures happen to be stable.
  # ApplicationController#set_current_outlet calls this once per request
  # and stashes the result in Current.newsroom; for_outlet scopes prefer
  # Current.newsroom, so the per-request hot path stays at one DB query.
  def newsroom
    Newsroom.find_by!(outlet_module: outlet_key)
  end

  # Per-outlet stylesheet at app/outlets/<outlet>/assets/<outlet>/style.css.
  # Returns the asset name for `stylesheet_link_tag`, or nil if the outlet
  # doesn't ship one. Memoized at the module level — file existence is fixed
  # at boot.
  def stylesheet
    return @stylesheet if defined?(@stylesheet)
    name = outlet_key.underscore
    rel = "#{name}/style"
    @stylesheet = File.exist?(Rails.root.join("app/outlets/#{name}/assets/#{rel}.css")) ? rel : nil
  end

  # Asset name (or nil) for the outlet's favicon. Layouts fall back to the
  # global /icon.png when nil. Outlets override to ship their own.
  def favicon = nil

  # Mobile browser chrome / Android home-screen color. Defaults to the
  # outlet's accent color so the chrome matches the brand.
  def theme_color = accent_color

  # Gate is required on every outlet — declare `def gate` per env using
  # a case-on-Rails.env. There is intentionally NO inherited default:
  # gates are security-critical config and should be co-located with
  # the rest of an outlet's identity, not silently inherited.
  #
  # See app/outlets/gates/ for the available strategy classes
  # (AdminOnly, EmailAllowlist, SharedPassword) and docs/OUTLETS.md
  # for picking-a-gate guidance.

  # Per-outlet feature config — same shape as `gate`: each method
  # returns either a configured object (feature enabled) or nil
  # (feature disabled). Outlets override to opt in or customize.
  # Defaults below mean: a brand new outlet ships with comments off,
  # no mailing-list popup, and no legal-page links until it explicitly
  # turns each on.

  # Reader comments on posts. Object presence = enabled (UI rendered,
  # CommentsController accepts writes for this outlet).
  def comments = nil

  # Slide-up mailing-list signup popup at the bottom of post pages.
  # Carries all copy + the form's POST endpoint.
  def mailing_list_cta = nil

  # Terms / Privacy page wiring. Always-or-never per outlet (nil = no
  # legal links anywhere, no local /terms or /privacy route).
  def legal = nil
end
