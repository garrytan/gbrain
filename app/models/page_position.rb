class PagePosition < ApplicationRecord
  # == Data Documentation ==
  # Homepage slot assignment. Controls which posts appear in which positions.
  #
  # == Key Columns ==
  # page: string.
  # position: integer.
  # positionable_type: string.
  # positionable_id: integer.
  # pinned_at: datetime (nullable).

  # ═══ Schema ═══
  #
  # Generic polymorphic table for pinning content to named positions on any page.
  #
  #   page_positions
  #   ├── page        string   ("homepage", extensible to other pages)
  #   ├── position    integer  (1-5 for homepage)
  #   ├── positionable_type/id (Post, Story, or anything future)
  #   ├── pinned_at   datetime
  #   └── UNIQUE: [page, position]
  #
  # One item per position per page. Pinning to an occupied position replaces the
  # existing item (handled by Positionable concern's pin_to_position!).

  belongs_to :positionable, polymorphic: true

  validates :page, presence: true
  validates :position, presence: true, numericality: { only_integer: true, greater_than: 0 }
  validates :position, uniqueness: { scope: :page }

  HOMEPAGE_CACHE_KEY = "homepage_body"

  POSITION_NAMES = {
    "homepage" => {
      1 => "Hero",
      2 => "Headline 1",
      3 => "Headline 2",
      4 => "Card Left",
      5 => "Card Right"
    }
  }.freeze

  after_commit :invalidate_homepage_cache, if: -> { page == "homepage" }

  def position_name
    POSITION_NAMES.dig(page, position) || "Position #{position}"
  end

  # All valid positions for a given page
  def self.positions_for(page)
    POSITION_NAMES.fetch(page, {})
  end

  # Get the item at a specific position on a page
  def self.at_position(position, page: "homepage")
    find_by(page: page, position: position)&.positionable
  end

  # All occupied positions for a page as { position => item }
  def self.occupied_positions(page: "homepage")
    where(page: page).includes(:positionable).index_by(&:position).transform_values(&:positionable)
  end

  private

  def invalidate_homepage_cache
    Rails.cache.delete(HOMEPAGE_CACHE_KEY)
    Rails.cache.delete(Post::FEED_CACHE_KEY) if defined?(Post::FEED_CACHE_KEY)
  end
end
