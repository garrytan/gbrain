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
  NON_OUTLET_FILES = %w[hosted gate page_cache].freeze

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

  # Gate in front of this outlet, or nil for "open." Default: every
  # outlet is walled in staging with the shared "staging" code.
  # Outlets override this to add a production gate.
  def gate
    Outlets::Gate.new(code: "staging", headline: "Staging") if Rails.env.staging?
  end
end
