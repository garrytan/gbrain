# frozen_string_literal: true

# A newsroom owns content (posts) and maps 1:1 to an Outlet module.
#
# ┌─────────────────────┐          ┌─────────────────────┐
# │ Newsroom (DB)       │          │ Outlet (Ruby module) │
# │ outlet: "GarrysList"│──────────│ Outlets::GarrysList  │
# │ has_many :posts     │          │ host, features, etc. │
# └─────────────────────┘          └─────────────────────┘
class Newsroom < ApplicationRecord
  has_many :posts

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true
  validates :outlet, presence: true, uniqueness: true

  def outlet_module
    Outlets::Hosted.all.find { |o| o.name.demodulize == outlet } || Outlets::GarrysList
  end

  def theme
    Newsroom::Theme.new(outlet_module)
  end
end
