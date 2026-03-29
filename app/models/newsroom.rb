# frozen_string_literal: true

# A newsroom owns content (posts) and maps 1:1 to an Outlet module.
#
# ┌────────────────────────────────┐          ┌─────────────────────┐
# │ Newsroom (DB)                  │          │ Outlet (Ruby module) │
# │ outlet_module: "GarrysList"    │──────────│ Outlets::GarrysList  │
# │ has_many :posts                │          │ host, features, etc. │
# └────────────────────────────────┘          └─────────────────────┘
class Newsroom < ApplicationRecord
  # == Data Documentation ==
  # Multi-tenant newsroom. Maps to an Outlet module for branding/features.
  #
  # == Key Columns ==
  # name: string.
  # slug: string.
  # outlet_module: string.

  has_many :newsroom_memberships, dependent: :destroy
  has_many :members, through: :newsroom_memberships, source: :user
  has_many :posts

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true
  validates :outlet_module, presence: true, uniqueness: true

  def outlet
    Outlets::Hosted.for_outlet(outlet_module)
  end

  def theme
    Newsroom::Theme.new(outlet)
  end
end
