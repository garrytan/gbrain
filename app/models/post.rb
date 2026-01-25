class Post < ApplicationRecord
  belongs_to :author, class_name: "User"
  belongs_to :content_bundle, optional: true
  has_many :comments, dependent: :destroy
  has_many :post_classifications, dependent: :destroy
  has_many :channels, through: :post_classifications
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

  # Inherit classifications from ContentBundle when Post is created from a bundle
  after_create :inherit_classifications, if: :content_bundle

  # Sync to RAG when published, remove when unpublished/destroyed
  after_save :sync_to_rag, if: :should_sync_to_rag?
  after_destroy :remove_from_rag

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

  def should_sync_to_rag?
    # Sync if:
    # 1. Status changed (publishing/unpublishing)
    # 2. Post is published and title changed
    # 3. Post is published (content hash check in service will skip if unchanged)
    saved_change_to_status? || (published? && saved_change_to_title?) || published?
  end

  def sync_to_rag
    if published?
      BlogPostRagService.sync_post(self)
    else
      # Unpublished - remove from RAG
      BlogPostRagService.new(self).remove
    end
  rescue => e
    Rails.logger.error("Post#sync_to_rag failed: #{e.message}")
  end

  def remove_from_rag
    BlogPostRagService.new(self).remove
  rescue => e
    Rails.logger.error("Post#remove_from_rag failed: #{e.message}")
  end

  def inherit_classifications
    return unless content_bundle&.root_content_source

    content_bundle.root_content_source.content_classifications.each do |cc|
      post_classifications.create!(
        channel: cc.channel,
        confidence: cc.confidence,
        inherited: true
      )
    end
  end
end
