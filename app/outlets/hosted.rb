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

  # All registered outlets. Dir.glob scans app/outlets/ for .rb files,
  # constantizes each, returns the list. Two files, nanoseconds.
  NON_OUTLET_FILES = %w[hosted gate].freeze

  def self.all
    Dir[File.expand_path("*.rb", __dir__)].filter_map do |file|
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

  # Gate in front of this outlet, or nil for "open." Default: every
  # outlet is walled in staging with the shared "staging" code.
  # Outlets override this to add a production gate.
  def gate
    Outlets::Gate.new(code: "staging", headline: "Staging") if Rails.env.staging?
  end
end
