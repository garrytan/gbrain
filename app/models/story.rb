class Story < ApplicationRecord
  # == Data Documentation ==
  # Editorial story grouping related posts under a narrative arc.
  #
  # == Status Lifecycle ==
  # draft → published | archived | on_deck
  # on_deck → published | archived
  #
  # == Key Columns ==
  # title: string.
  # tldr: text (nullable).
  # status: string.
  # position: integer (nullable).
  # generated_at: datetime (nullable).
  # post_count: integer (nullable).
  # latest_post_at: datetime (nullable).
  # revision_instructions: text (nullable).
  # representative_post_id: integer (nullable).
  # admin_edited_at: datetime (nullable).
  # excluded_post_ids: integer (nullable).
  # generation_status: string (nullable).
  # generation_started_at: datetime (nullable).

  # ═══ State Machine ═══
  #
  #                  publish
  #     ┌─────────┐ ────────► ┌───────────┐
  #     │  draft  │           │ published │ ◄── pin/unpin
  #     └─────────┘ ◄──────── └───────────┘     (only published)
  #                 unarchive        │
  #                     ▲            │ archive (auto-unpins)
  #                     │            ▼
  #                     │      ┌──────────┐
  #                     └───── │ archived │
  #                            └──────────┘
  #
  #     ┌──────────┐  promote   ┌───────────┐
  #     │ on_deck  │ ─────────► │ published │
  #     └──────────┘            └───────────┘
  #          │ archive
  #          ▼
  #     ┌──────────┐
  #     │ archived │
  #     └──────────┘
  #
  #     Regenerate: draft, published, or on_deck (active)
  #     Reingest:   global (re-clusters all)

  include Positionable
  include Featurable

  STATUSES = %w[draft published archived on_deck].freeze

  # Cache keys. Both are PREFIXES — actual keys in use are outlet-scoped:
  # "#{INDEX_CACHE_KEY}:#{outlet_key}" and the show variant below.
  INDEX_CACHE_KEY = "stories_index_body".freeze
  SHOW_CACHE_KEY_PREFIX = "story_show".freeze

  def self.show_cache_key(story_id, outlet_key)
    "#{SHOW_CACHE_KEY_PREFIX}:#{outlet_key}/#{story_id}"
  end

  belongs_to :newsroom
  belongs_to :representative_post, class_name: "Post", optional: true

  # Transitional: default to Current.newsroom so callers without explicit
  # newsroom (tests, legacy jobs) don't hit the NOT NULL constraint.
  # Remove once every Story.create!/new site passes newsroom: explicitly.
  before_validation :set_default_newsroom, on: :create

  has_many :story_posts, dependent: :destroy
  has_many :posts, through: :story_posts
  has_many :story_channels, dependent: :destroy
  has_many :channels, through: :story_channels
  has_many :news_scans, dependent: :nullify
  has_many :news_scan_clusters, dependent: :nullify
  has_many :news_scan_articles, dependent: :nullify

  validates :title, presence: true
  validates :status, presence: true, inclusion: { in: STATUSES }

  scope :published, -> { where(status: "published") }
  scope :draft, -> { where(status: "draft") }
  scope :archived, -> { where(status: "archived") }
  scope :on_deck, -> { where(status: "on_deck") }
  scope :active, -> { where(status: %w[draft published on_deck]) }
  scope :by_latest, -> { order(latest_post_at: :desc) }
  scope :by_position, -> { order(position: :asc) }

  # Public-facing query scope. See Post#for_outlet for the full pattern.
  scope :for_outlet, ->(outlet = Current.outlet) {
    raise ArgumentError, "for_outlet requires an outlet (Current.outlet is nil)" unless outlet
    where(newsroom: (outlet == Current.outlet && Current.newsroom) || outlet.newsroom)
  }

  # Canonical preload tree for stories rendered on public listing pages.
  # Mirrors Post.with_homepage_preloads — the representative_post needs the
  # full Post::HOMEPAGE_INCLUDES tree to avoid N+1s on permaslugs and
  # active_storage_attachments when rendered alongside posts.
  scope :with_homepage_preloads, -> {
    includes(:channels, representative_post: Post::HOMEPAGE_INCLUDES)
  }

  after_commit :invalidate_homepage_cache, on: [:update, :destroy], if: :should_invalidate_homepage_cache?

  # ─────────────────────────────────────────────────────────
  # Admin Edit Tracking
  # ─────────────────────────────────────────────────────────

  # Admin edits expire after 14 days — after that, automated
  # consolidation and clustering can freely modify the story.
  def admin_edited_at?
    admin_edited_at.present? && admin_edited_at > 14.days.ago
  end

  # ─────────────────────────────────────────────────────────
  # Status Methods
  # ─────────────────────────────────────────────────────────

  def published?
    status == "published"
  end

  def draft?
    status == "draft"
  end

  def archived?
    status == "archived"
  end

  def on_deck?
    status == "on_deck"
  end

  def publish!
    update!(status: "published")
  end

  # Archive auto-unpins from homepage
  def archive!
    transaction do
      unpin! if pinned?
      update!(status: "archived")
    end
  end

  def unarchive!
    update!(status: "draft")
  end

  # ─────────────────────────────────────────────────────────
  # Featurable (homepage card rendering)
  # ─────────────────────────────────────────────────────────

  def featured_title = title
  def featured_tldr = tldr
  def featured_image_url = representative_post&.featured_content_media&.display_image_url
  def featured_path = "/stories/#{id}"
  def featured_type = :story

  # Duck-type methods for homepage partials shared with Post
  def featured_content_media = representative_post&.featured_content_media
  def hero_youtube? = false
  def hero_video? = false
  def hero_media = nil
  def subtitle = nil
  def display_date = latest_post_at
  def published_at = created_at
  def read_time_minutes = nil

  # ─────────────────────────────────────────────────────────
  # Story Finder (Exa search)
  # ─────────────────────────────────────────────────────────

  # Query string for Exa neural search — story title + truncated TLDR.
  def exa_search_query
    parts = [title]
    parts << tldr.truncate(100, omission: "") if tldr.present?
    parts.join(" ").squish
  end

  # ─────────────────────────────────────────────────────────
  # Post Management
  # ─────────────────────────────────────────────────────────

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

  # Merge another story into this one.
  # Moves all posts from source, copies commentary for new posts,
  # archives the source, and recomputes stats.
  def merge_from!(source_story)
    transaction do
      source_story.story_posts.includes(:post).each do |source_sp|
        target_sp = story_posts.find_or_create_by!(post: source_sp.post)
        if target_sp.commentary.blank? && source_sp.commentary.present?
          target_sp.update!(commentary: source_sp.commentary)
        end
      end
      source_story.archive!
      recompute_channels!
      recompute_stats!
    end
  end

  # Add a post to this story, recompute stats
  def add_post!(post)
    story_posts.find_or_create_by!(post: post)
    recompute_stats!
    recompute_channels!
  end

  # Remove a post from this story, recompute stats
  def remove_post!(post)
    story_posts.where(post: post).destroy_all
    recompute_stats!
    recompute_channels!
  end

  private

  def should_invalidate_homepage_cache?
    return true if destroyed?
    saved_change_to_status? # Affects "Top Stories" section
  end

  def invalidate_homepage_cache
    Outlets::PageCache.invalidate_listings(:homepage, :feed, :stories_index)
    Outlets::PageCache.invalidate_story_show(id, newsroom&.outlet_module)
  rescue => e
    Rails.logger.error("Story#invalidate_homepage_cache failed: #{e.message}")
  end

  private

  def set_default_newsroom
    return if newsroom.present?
    self.newsroom = Current.newsroom || begin
      Sentry.capture_message(
        "Story created without explicit newsroom — falling back to Newsroom.default",
        level: :warning,
        extra: { backtrace: caller(0, 8) }
      ) if defined?(Sentry)
      Newsroom.default
    end
  end
end
