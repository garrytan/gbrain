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
  # RA's public stylesheet scopes every rule under `body.ra`. The newsroom
  # admin layout reads this when @outlet_themed is true so the article
  # preview inherits RA's full public-site styling.
  def body_class     = "ra"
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

  # Shared code, not a real secret — hardcoded on purpose. Anyone in
  # the YC orbit who has the link knows the code; rotating it is a
  # source-edit + redeploy, not a credentials operation.
  def gate
    case Rails.env
    when "staging"
      Outlets::Gates::SharedPassword.new(
        code: "ycombo",
        headline: "Root Access (staging)",
        subhead: "Enter the code to continue."
      )
    when "production"
      Outlets::Gates::SharedPassword.new(
        code: "ycombo",
        headline: "Root Access",
        subhead: "Enter the code to continue."
      )
    end
  end

  # RA does not host comments or a mailing-list popup. RA's pages tree
  # (app/outlets/root_access/pages/) intentionally omits terms/privacy —
  # the local /terms and /privacy routes 404 on the RA host. RA's footer
  # (in its own layout) hardcodes the YC legal URLs directly.
  def comments         = nil
  def mailing_list_cta = nil

  # 8-bit pixel-art featured images instead of GL's atmospheric surrealism.
  # Tweak the look at app/outlets/root_access/prompts/image_*.txt.
  def image_style = Outlets::RootAccess::ImageStyle
end
