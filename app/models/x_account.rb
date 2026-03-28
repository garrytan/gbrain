class XAccount < ApplicationRecord
  belongs_to :organization, optional: true
  belongs_to :writer, class_name: "User", optional: true  # contributing writer whose pipeline this feeds
  has_many :tweet_links, dependent: :destroy
  has_many :x_posts, dependent: :destroy

  validates :username, presence: true, uniqueness: true

  scope :active, -> { where(active: true) }
  scope :garry, -> { where(is_garry: true) }
  scope :article_sources, -> { where(can_become_root_content_source: true) }

  def self.garry_account
    garry.first
  end

  def affinity_score
    return 100 if is_garry?
    organization&.gl_affinity_score || 0
  end

  def to_s
    "@#{username}"
  end
end
