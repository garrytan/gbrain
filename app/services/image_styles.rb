# frozen_string_literal: true

# Resolver for per-outlet image styles. Each Outlet module owns its own
# ImageStyle (e.g. Outlets::GarrysList::ImageStyle) — see
# app/outlets/<outlet>/image_style.rb and the prompts under
# app/outlets/<outlet>/prompts/.
#
# Use this from job/service code that has a post or newsroom in hand:
#
#   ImageStyles.for_post(post)
#   ImageStyles.for_newsroom(newsroom)
module ImageStyles
  def self.for_post(post)
    for_newsroom(post&.newsroom)
  end

  def self.for_newsroom(newsroom)
    newsroom&.image_style || Outlets::GarrysList::ImageStyle
  end
end
