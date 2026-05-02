# frozen_string_literal: true

module Outlets::RootAccess
  include Outlets::Hosted

  def host           = Rails.env.production? ? "root.ycombinator.com" : "root.ycstage.com"
  def site_name      = "Root Access"
  def tagline        = "A publication of Y Combinator."
  def twitter_handle = "@rootaccess"
  def og_image       = "root_access/images/og.png"
  def logo           = "root_access/images/logo.png"
  def logo_dark      = "root_access/images/logo-dark.png"
  def yc_logo        = "root_access/images/yc-logo.svg"
  def favicon        = "root_access/images/logo.png"
  def features       = %w[posts x_threads voice]
  def accent_color   = "#ff6600"
  def sidebar_bg     = "#0a0a0a"
  def content_bg     = "#ffffff"
  def card_bg        = "#ffffff"
  def border_color   = "#e5e5e5"
  def border_subtle  = "#f0f0f0"
  def neutral_bg     = "#f5f5f5"
  def text_primary   = "#111111"
  def text_secondary = "#333333"
  def text_muted     = "#888888"
  def view_path      = Rails.root.join("app/outlets/root_access/views")

  def gate
    if Rails.env.production?
      Outlets::Gate.new(code: "ycombo", headline: "Root Access", subhead: "Enter the code to continue.")
    else
      super
    end
  end
end
