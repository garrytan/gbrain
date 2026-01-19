class Post < ApplicationRecord
  belongs_to :author, class_name: "User"
  has_many :comments, dependent: :destroy
  has_rich_text :content
  has_one_attached :featured_image

  VISIBILITIES = %w[public members_only].freeze
  STATUSES = %w[draft published archived].freeze

  validates :title, presence: true
  validates :slug, presence: true, uniqueness: true, format: { with: /\A[a-z0-9-]+\z/, message: "can only contain lowercase letters, numbers, and hyphens" }
  validates :visibility, inclusion: { in: VISIBILITIES }
  validates :status, inclusion: { in: STATUSES }
  validates :featured_image, content_type: %w[image/png image/jpeg image/gif image/webp]

  scope :published, -> { where(status: "published") }
  scope :drafts, -> { where(status: "draft") }
  scope :archived, -> { where(status: "archived") }
  scope :public_posts, -> { where(visibility: "public") }
  scope :members_only, -> { where(visibility: "members_only") }
  scope :by_published_at, -> { order(published_at: :desc) }

  before_validation :generate_slug, on: :create, if: -> { slug.blank? && title.present? }

  def published?
    status == "published"
  end

  def draft?
    status == "draft"
  end

  def members_only?
    visibility == "members_only"
  end

  def publish!
    update!(status: "published", published_at: Time.current)
  end

  def archive!
    update!(status: "archived")
  end

  def visible_to?(user)
    return true if visibility == "public"
    return false unless user

    user.verified? || user.admin?
  end

  def to_param
    slug
  end

  private

  def generate_slug
    self.slug = title.parameterize
  end
end
