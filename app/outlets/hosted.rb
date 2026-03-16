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
  def self.all
    Dir[File.expand_path("*.rb", __dir__)].filter_map do |file|
      basename = File.basename(file, ".rb")
      next if basename == "hosted"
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
end
