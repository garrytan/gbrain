class Post < ApplicationRecord
  belongs_to :author, class_name: "User"
  belongs_to :content_bundle, optional: true
  belongs_to :approved_by, class_name: "User", optional: true
  has_many :comments, dependent: :destroy
  has_many :post_classifications, dependent: :destroy
  has_many :channels, through: :post_classifications
  has_rich_text :content
  has_one_attached :featured_image do |attachable|
    attachable.variant :hero, resize_to_limit: [1500, 1500]    # Full-width hero images
    attachable.variant :card, resize_to_fill: [800, 450]       # List/card thumbnails
    attachable.variant :thumb, resize_to_limit: [400, 400]     # Small thumbnails
  end

  # CloudFront CDN URL for featured images
  # In production with S3, returns CloudFront URL; in development, returns nil (use Rails helpers)
  def featured_image_url(size = :hero)
    return nil unless featured_image.attached?
    return nil unless size.in?([:hero, :card, :thumb])
    return nil unless Rails.application.config.active_storage.service == :amazon

    begin
      variant = featured_image.variant(size).processed
      cloudfront_url(variant.key)
    rescue ActiveStorage::InvariableError
      cloudfront_url(featured_image.key)
    end
  end

  VISIBILITIES = %w[public members_only].freeze
  STATUSES = %w[draft published archived].freeze
  GENERATION_STATUSES = %w[manual generating generated edited failed].freeze

  validates :title, presence: true
  validates :slug, presence: true, uniqueness: true, format: { with: /\A[a-z0-9-]+\z/, message: "can only contain lowercase letters, numbers, and hyphens" }
  validates :visibility, inclusion: { in: VISIBILITIES }
  validates :status, inclusion: { in: STATUSES }
  validates :generation_status, inclusion: { in: GENERATION_STATUSES }
  validates :featured_image, content_type: %w[image/png image/jpeg image/gif image/webp]

  scope :published, -> { where(status: "published") }
  scope :drafts, -> { where(status: "draft") }
  scope :archived, -> { where(status: "archived") }
  scope :public_posts, -> { where(visibility: "public") }
  scope :members_only, -> { where(visibility: "members_only") }
  scope :by_published_at, -> { order(published_at: :desc) }
  scope :pending_review, -> { where(generation_status: %w[generated edited], status: "draft") }
  scope :feed_published, -> { published.order(published_at: :desc) }

  before_validation :generate_slug, on: :create, if: -> { slug.blank? && title.present? }

  # Inherit classifications from ContentBundle when Post is created from a bundle
  after_create :inherit_classifications, if: :content_bundle
  after_create_commit :classify_if_manual, unless: :content_bundle

  # Sync to RAG when published (async), remove when unpublished/destroyed
  after_commit :queue_rag_sync, on: [:create, :update], if: :should_sync_to_rag?
  after_destroy_commit :remove_from_rag

  def published?
    status == "published"
  end

  def draft?
    status == "draft"
  end

  def members_only?
    visibility == "members_only"
  end

  # Generation status helpers
  def generation_status_manual?
    generation_status == "manual"
  end

  def generation_status_generating?
    generation_status == "generating"
  end

  def generation_status_generated?
    generation_status == "generated"
  end

  def generation_status_edited?
    generation_status == "edited"
  end

  def generation_status_failed?
    generation_status == "failed"
  end

  # Structured content accessors
  def tldr
    structured_content["tldr"]
  end

  def body
    structured_content["body"]
  end

  def call_to_action
    structured_content["call_to_action"]
  end

  def related_links
    structured_content["related_links"] || []
  end

  def has_related_links?
    related_links.present?
  end

  def has_call_to_action?
    call_to_action.present? && call_to_action["text"].present?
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

  def cloudfront_url(key)
    host = ENV["CLOUDFRONT_HOST"] || "#{ENV['AWS_BUCKET'] || 'garryslist-public'}.s3.amazonaws.com"
    "https://#{host}/#{key}"
  end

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

  def queue_rag_sync
    if published?
      SyncPostToRagJob.perform_later(id)
    else
      # Unpublished - remove from RAG synchronously
      BlogPostRagService.new(self).remove
    end
  rescue => e
    Rails.logger.error("Post#queue_rag_sync failed: #{e.message}")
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

  def classify_if_manual
    return if post_classifications.any?
    ClassifyPostJob.perform_later(id)
  end
end
