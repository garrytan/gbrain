# frozen_string_literal: true

# Garry's Guide — voter-guide-only outlet served on garrysguide.org.
# Same Rails app, different host, dedicated layout.
#
# Public, no gate. Comments + mailing-list popup off — voter guide is a
# reference site, not a community. Inherits GL's earth/bridge palette
# since the action logo and brand carry the same warm tones; no custom
# stylesheet shipped (so no body_class needed).
#
# Non-voter-guide routes on this host are 301'd back to garryslist.org
# by ApplicationController#enforce_garrys_guide_host.
module Outlets::GarrysGuide
  include Outlets::Hosted

  def host           = AppConstants.garrys_guide_host
  def base_url       = AppConstants.garrys_guide_base_url
  def site_name      = "Garry's Guide"
  def tagline        = "Your voter guide for the Bay Area and California."
  def twitter_handle = "@garryslist"
  def og_image       = "garrys_guide/images/og.png"
  def logo           = "garrys_guide/images/logo.png"
  def logo_dark      = "garrys_guide/images/logo.png"
  # No dedicated favicon — fall back to the global /icon.png. The logo PNG
  # is ~942KB; using it as a favicon would download ~1MB on every page just
  # for the browser tab. Ship a small dedicated 32×32 in a follow-up.
  def features       = %w[voter_guide elections]
  def view_path      = Rails.root.join("app/outlets/garrys_guide/views")

  # Inherit GL's palette — Garry's Guide is the same brand family.
  def accent_color   = "#A5432E"
  def sidebar_bg     = "#2F2C27"
  def content_bg     = "#ffffff"
  def card_bg        = "#ffffff"
  def border_color   = "#C9C5C0"
  def border_subtle  = "#E2DFDA"
  def neutral_bg     = "#E2DFDA"
  def text_primary   = "#2F2C27"
  def text_secondary = "#4A4840"
  def text_muted     = "#666260"

  # Public site. AdminOnly in staging until we're ready to share the
  # staging URL externally. Match GL.
  def gate
    case Rails.env
    when "staging" then Outlets::Gates::AdminOnly.new
    end
  end

  def comments         = nil
  def mailing_list_cta = nil
end
