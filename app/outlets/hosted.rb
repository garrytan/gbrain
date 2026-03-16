# frozen_string_literal: true

# Shared behavior for outlet modules + registry.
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

  # ── Registry ──────────────────────────────────────────────

  def self.all = @all

  def self.included(mod)
    mod.extend(mod)
    @all << mod
  end

  def self.for_host(hostname)
    @all.find { |o| o.host == hostname } || Outlets::GarrysList
  end

  def self.for_outlet(key)
    @all.find { |o| o.outlet_key == key } || Outlets::GarrysList
  end

  # ── Shared behavior ───────────────────────────────────────

  def outlet_key  = name.demodulize
  def base_url    = "https://#{host}"
  def feature?(f) = features.include?(f.to_s)
  def view_path   = nil
end
