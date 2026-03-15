# frozen_string_literal: true

module Outlets::RootAccess
  include Outlets::Hosted

  def host           = "rootaccess.com"
  def site_name      = "Root Access"
  def tagline        = "TBD"
  def twitter_handle = "@rootaccess"
  def og_image       = "og-root-access.png"
  def logo           = "logo-root-access.png"
  def logo_dark      = "logo-root-access-dark.png"
  def features       = %w[posts x_threads voice]
  def accent_color   = "#fb651e"
  def sidebar_bg     = "#0a0a0a"
  def content_bg     = "#ffffff"
  def view_path      = Rails.root.join("app/outlets/outlets/root_access/views")
end
