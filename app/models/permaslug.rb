class Permaslug < ApplicationRecord
  belongs_to :post

  validates :slug, presence: true, uniqueness: true
  validates :post_id, presence: true

  scope :primary, -> { where(primary: true) }

  # Find a post by any of its permaslugs
  def self.find_post_by_slug(slug)
    permaslug = find_by(slug: slug)
    permaslug&.post
  end
end
