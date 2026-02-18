class Story < ApplicationRecord
  STATUSES = %w[draft published archived].freeze

  has_many :story_posts, dependent: :destroy
  has_many :posts, through: :story_posts
  has_many :story_channels, dependent: :destroy
  has_many :channels, through: :story_channels

  validates :title, presence: true
  validates :status, presence: true, inclusion: { in: STATUSES }

  scope :published, -> { where(status: "published") }
  scope :draft, -> { where(status: "draft") }
  scope :archived, -> { where(status: "archived") }
  scope :active, -> { where(status: %w[draft published]) }
  scope :by_latest, -> { order(latest_post_at: :desc) }
  scope :by_position, -> { order(position: :asc) }

  def published?
    status == "published"
  end

  def archived?
    status == "archived"
  end

  # Recompute story_channels from constituent posts' channel assignments
  def recompute_channels!
    channel_ids = posts.joins(:post_classifications)
                       .pluck("post_classifications.channel_id")
                       .uniq

    self.channel_ids = channel_ids
  end

  # Recompute denormalized fields from posts
  def recompute_stats!
    update!(
      post_count: story_posts.count,
      latest_post_at: posts.maximum(:display_date) || posts.maximum(:published_at)
    )
  end
end
