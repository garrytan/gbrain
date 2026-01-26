class Post < ApplicationRecord
  belongs_to :author, class_name: "User"
  belongs_to :content_bundle, optional: true
  belongs_to :approved_by, class_name: "User", optional: true
  has_many :comments, dependent: :destroy
  has_many :post_classifications, dependent: :destroy
  has_many :channels, through: :post_classifications
  has_many :permaslugs, dependent: :destroy
  has_one :primary_permaslug, -> { where(primary: true) }, class_name: "Permaslug"
  has_rich_text :content
  has_one_attached :featured_image do |attachable|
    attachable.variant :hero, resize_to_limit: [1500, 1500]    # Full-width hero images
    attachable.variant :card, resize_to_fill: [800, 450]       # List/card thumbnails
    attachable.variant :thumb, resize_to_limit: [400, 400]     # Small thumbnails
  end

  # CloudFront CDN URL for featured images
  # Returns CDN URL when CloudFront is configured; otherwise returns nil (use Rails helpers)
  def featured_image_url(size = :hero)
    return nil unless featured_image.attached?
    return nil unless size.in?([:hero, :card, :thumb])
    return nil unless self.class.cloudfront_enabled?

    begin
      variant = featured_image.variant(size).processed
      self.class.cloudfront_url(variant.key)
    rescue ActiveStorage::InvariableError
      self.class.cloudfront_url(featured_image.key)
    end
  end

  # Class methods for CloudFront URL generation (shared across models)
  def self.cloudfront_host
    @cloudfront_host ||= Rails.application.credentials.dig(:aws, :cloudfront_host)
  end

  def self.cloudfront_enabled?
    cloudfront_host.present?
  end

  def self.cloudfront_url(key)
    return nil unless cloudfront_enabled?
    "https://#{cloudfront_host}/#{key}"
  end

  VISIBILITIES = %w[public members_only].freeze
  STATUSES = %w[draft published archived rejected].freeze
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
  scope :rejected, -> { where(status: "rejected") }
  scope :public_posts, -> { where(visibility: "public") }
  scope :members_only, -> { where(visibility: "members_only") }
  scope :pending_review, -> { where(generation_status: %w[generated edited], status: "draft") }
  scope :newest_first, -> { order(Arel.sql("COALESCE(posts.display_date, posts.created_at) DESC")) }
  # Feed-eligible: only published posts (not archived or rejected)
  scope :feed_eligible, -> { published }

  before_validation :generate_slug, on: :create, if: -> { slug.blank? && title.present? }

  # Inherit classifications from ContentBundle when Post is created from a bundle
  after_create :inherit_classifications, if: :content_bundle
  after_create_commit :classify_if_manual, unless: :content_bundle

  # Create permaslug when post is created
  after_create :create_initial_permaslug

  # Sync to RAG when published (async), remove when unpublished/destroyed
  after_commit :queue_rag_sync, on: [:create, :update], if: :should_sync_to_rag?
  after_destroy_commit :remove_from_rag

  def published?
    status == "published"
  end

  def draft?
    status == "draft"
  end

  def archived?
    status == "archived"
  end

  def rejected?
    status == "rejected"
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

  def reject!
    update!(status: "rejected")
  end

  def unreject!
    update!(status: "draft")
  end

  def visible_to?(user)
    return true if visibility == "public"
    return false unless user

    user.verified? || user.admin?
  end

  def to_param
    slug
  end

  # Update the post's slug and create a new permaslug if needed
  # Old permaslugs are preserved so old URLs continue working
  def update_slug!(new_slug)
    return if new_slug == slug

    # Demote current primary permaslug
    permaslugs.primary.update_all(primary: false)

    # Create new primary permaslug (or find existing and promote)
    permaslug = permaslugs.find_or_create_by!(slug: new_slug)
    permaslug.update!(primary: true)

    # Update the post's slug
    update!(slug: new_slug)
  end

  # Find a post by slug or permaslug
  def self.find_by_slug_or_permaslug(slug_or_permaslug)
    find_by(slug: slug_or_permaslug) || Permaslug.find_post_by_slug(slug_or_permaslug)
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

  def create_initial_permaslug
    permaslugs.find_or_create_by!(slug: slug) do |ps|
      ps.primary = true
    end
  end
end
