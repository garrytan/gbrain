# frozen_string_literal: true

# Registration concern for outlet modules.
#
# `include Outlets::Hosted` at the top of each outlet module:
# 1. Calls mod.extend(mod) — promotes instance methods to module methods
# 2. Registers the module in @all for host lookup
#
# Methods defined after the include line are resolved at call time
# via the ancestor chain, not at include time.
#
# Pattern: https://beautifulruby.com/code/framework-detection
#
# ┌────────────────────────────────────────────────────────────┐
# │  Outlets::Hosted.for_host("garryslist.org")                │
# │    → scans @all (2 elements), matches on .host             │
# │    → returns Outlets::GarrysList module                     │
# │    → fallback: Outlets::GarrysList for unknown hosts        │
# └────────────────────────────────────────────────────────────┘
module Outlets::Hosted
  @all = []
  @loaded = false

  def self.all
    load_all! unless @loaded
    @all
  end

  def self.included(mod)
    mod.extend(mod)
    @all << mod
  end

  def self.for_host(hostname)
    load_all! unless @loaded
    @all.find { |o| o.host == hostname } || Outlets::GarrysList
  end

  def self.for_outlet(key)
    load_all! unless @loaded
    @all.find { |o| o.outlet_key == key } || Outlets::GarrysList
  end

  # Eagerly load all outlet modules so they self-register via include.
  # Zeitwerk is lazy — without this, modules aren't loaded until referenced.
  def self.load_all!
    Dir[File.expand_path("../*.rb", __FILE__)].each do |file|
      basename = File.basename(file, ".rb")
      next if basename == "hosted"
      "Outlets::#{basename.camelize}".constantize
    end
    @loaded = true
  end

  # Shared behavior all hosted outlets get
  def outlet_key  = name.demodulize  # "GarrysList", "RootAccess" — matches newsroom.outlet column
  def base_url    = "https://#{host}"
  def feature?(f) = features.include?(f.to_s)
  def view_path   = nil  # override in outlets that have their own views
end
