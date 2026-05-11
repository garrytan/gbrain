# frozen_string_literal: true

module Outlets::GarrysList
  include Outlets::Hosted

  def host           = AppConstants.site_host
  def base_url       = AppConstants.site_base_url
  def site_name      = "Garry's List"
  def tagline        = "A 501(c)(4) civic engagement organization for the Bay Area and California."
  def twitter_handle = "@garryslist"
  def og_image       = "garrys_list/images/og.png"
  def logo           = "garrys_list/images/logo.png"
  def logo_dark      = "garrys_list/images/logo-dark.png"
  def action_logo    = "garrys_list/images/action-logo.png"
  def features       = %w[posts x_threads voice chat memberships elections digests comments stripe applications affinity_scoring email_outreach voter_guide article_ideas video_gen]
  def accent_color   = "#A5432E"
  def sidebar_bg     = "#2F2C27"
  def content_bg     = "#f5f3f0"
  def card_bg        = "#ffffff"
  def border_color   = "#C9C5C0"
  def border_subtle  = "#E2DFDA"
  def neutral_bg     = "#E2DFDA"
  def text_primary   = "#2F2C27"
  def text_secondary = "#4A4840"
  def text_muted     = "#666260"

  def gate
    case Rails.env
    when "staging" then Outlets::Gates::AdminOnly.new
    end
  end

  def comments = Outlets::Comments.new

  def mailing_list_cta
    Outlets::MailingListCta.new(
      greeting: "Welcome to Garry's List.",
      pitch: "We explain the world from a builder's lens.",
      subtitle: "Want to join the citizen's union? Apply in 5 minutes.",
      cta_label: "Join Garry's List",
      endpoint_path: "/article-join"
    )
  end
end
