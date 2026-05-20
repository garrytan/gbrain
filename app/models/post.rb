class Post < ApplicationRecord
  # == Data Documentation ==
  # Blog posts. Generated from ContentBundles via LLM pipeline, or manually authored.
  # Two independent state dimensions: status (publishing) and generation_status (pipeline).
  # Body stored via ActionText (action_text_rich_texts), NOT in this table.
  #
  # == Status Lifecycle: status ==
  # draft → published | archived | rejected | hidden
  # published → archived | hidden
  # archived → draft (re-open)
  #
  # == Status Lifecycle: generation_status ==
  # manual (hand-written, no pipeline)
  # generating → phase_1_research → phase_2_write → phase_3_source_audit → phase_3_fact_check → generated
  #            ↘ failed (at any step)
  # generated → edited (admin edited after generation)
  # Also: reingesting, step_1_urls..step_4_generation (legacy pipeline steps),
  #        comparing_versions, fact_checking
  #
  # == Status Lifecycle ==
  # draft | published | archived | rejected | hidden
  #
  # == Key Columns ==
  # title: String. Post title. Required.
  # subtitle: Text. Optional subtitle.
  # status: String. See lifecycle above. Values: draft, published, archived, rejected, hidden.
  # generation_status: String. See lifecycle above. Many values (see GENERATION_STATUSES constant).
  # generation_tier: String. "quick" | "agent" | nil. Determines generation pipeline.
  # visibility: String. "public" | "members_only".
  # category: String. Post category for navigation.
  # author_id: FK → User (non-standard). The post author.
  # approved_by_id: FK → User (non-standard). Admin who approved for publication.
  # approved_at: Timestamp. When approved.
  # published_at: Timestamp. When published. Used for feed ordering.
  # publish_at: Timestamp. Scheduled publish time (future publish).
  # display_date: Timestamp. Override date shown to readers (can differ from published_at).
  # content_bundle_id: FK → ContentBundle. Source material for generation.
  # article_idea_id: FK → ArticleIdea, nullable.
  # writing_voice_id: FK → WritingVoice, nullable.
  # writing_context_id: FK → WritingContext, nullable.
  # newsroom_id: FK → Newsroom. Multi-tenant scoping.
  # featured_content_media_id: FK → ContentMedia, nullable. Hero image.
  # featured_image_source_url: String. External hero image URL.
  # image_caption: Text. Hero image caption.
  # outline: JSONB. Post outline/structure planned by LLM.
  # research_context: JSONB. Research material gathered during phase_1.
  # research_briefing: JSONB. Structured briefing from research phase.
  # synthesis_context: JSONB. Cross-source synthesis context.
  # source_index: JSONB. Index of sources used, with citation mapping.
  # structured_content: JSONB. Structured content blocks (experimental).
  # pending_content_urls: JSONB Array. URLs still being crawled/processed.
  # draft_reviewer_ids: JSONB Array of User IDs assigned to review this draft.
  # generation_prompt: Text. Full prompt sent to LLM (debugging).
  # generation_response: Text. Raw LLM response (debugging).
  # user_prompt: Text. User's custom instructions for generation.
  # generated_at: Timestamp. When LLM generation completed.
  # async_job_type: String. Type of background job running.
  # async_job_started_at: Timestamp. When background job started.
  # outline_only: Boolean. If true, only generate outline (not full post).
  # view_count: Integer. Total views. DENORMALIZED — manually synced, may be stale.
  # view_count_7d: Integer. Views in last 7 days. DENORMALIZED.
  # view_count_synced_at: Timestamp. When view counts were last synced from ArticleView.
  # median_time_on_page: Float. Median seconds on page. DENORMALIZED.
  # median_time_on_page_7d: Float. 7-day median. DENORMALIZED.
  # fact_check_reviewed_at: Timestamp. When fact-check was last reviewed by admin.
  # cached_cost_cents: Decimal. Cached LLM generation cost.
  # search_vector: tsvector. Full-text search (Postgres trigger, don't set manually).
  # lock_version: Integer. Optimistic locking for concurrent edits.
  #
  # == Quirks ==
  # - body is ActionText (stored in action_text_rich_texts, NOT this table). Query via JOIN.
  # - view_count, view_count_7d, median_time_on_page are DENORMALIZED — synced from ArticleView, may be stale
  # - generation_status has ~15 values representing pipeline stages — check PROCESSING_STATUSES for "in progress"
  # - search_vector is auto-maintained by Postgres trigger
  # - lock_version enables optimistic locking (raises StaleObjectError on concurrent edits)
  # - writer_editing? bypasses generation_status validation (admin direct edits)
  #
  # == Non-Standard FKs ==
  # author_id → User (the post author)
  # approved_by_id → User (the admin who approved for publication)

  include Positionable
  include Featurable
  include UrlExtraction
  include Turbo::Broadcastable

  # Skip callbacks during seed import
  cattr_accessor :skip_callbacks_for_import, default: false

  belongs_to :newsroom
  belongs_to :author, class_name: "User"
  belongs_to :content_bundle, optional: true
  belongs_to :approved_by, class_name: "User", optional: true
  belongs_to :featured_content_media, class_name: "ContentMedia", optional: true
  belongs_to :writing_voice, optional: true
  belongs_to :writing_context, optional: true
  has_many :post_authors, dependent: :destroy
  has_many :byline_users, through: :post_authors, source: :user
  has_many :comments, dependent: :destroy
  has_many :draft_comments, dependent: :destroy
  has_many :comment_subscriptions, dependent: :destroy
  has_many :article_views, dependent: :destroy
  has_many :post_classifications, dependent: :destroy
  has_many :channels, through: :post_classifications

  # Override Rails default setter so admin-picked channels get inherited: false.
  # Without this, the DB default (inherited: true) makes admin picks
  # indistinguishable from AI-pipeline classifications.
  def channel_ids=(ids)
    incoming = Array(ids).reject(&:blank?).map(&:to_i).uniq
    existing = post_classifications.index_by(&:channel_id)

    # Remove classifications for channels no longer selected
    (existing.keys - incoming).each { |cid| existing[cid].destroy }

    # Add new classifications as manually assigned
    (incoming - existing.keys).each do |cid|
      post_classifications.create!(channel_id: cid, inherited: false, confidence: 1.0)
    end
  end
  has_many :permaslugs, dependent: :destroy
  has_many :post_bundle_associations, dependent: :destroy
  has_many :associated_bundles, through: :post_bundle_associations, source: :content_bundle
  has_many :processing_runs, dependent: :nullify
  has_many :post_versions, dependent: :destroy
  has_many :story_posts, dependent: :destroy
  belongs_to :article_idea, optional: true
  has_many :article_ideas, dependent: :nullify
  has_many :stories, through: :story_posts
  has_many :x_threads, dependent: :destroy
  has_many :post_notes, dependent: :destroy
  has_one :primary_permaslug, -> { where(primary: true) }, class_name: "Permaslug"
  has_rich_text :content

  # Standard OG image dimensions
  OG_IMAGE_WIDTH = 1200
  OG_IMAGE_HEIGHT = 630

  # ─────────────────────────────────────────────────────────
  # Page Cache Keys & Invalidation
  # ─────────────────────────────────────────────────────────
  #
  # Anonymous users get cached HTML via Rails.cache.fetch in controllers.
  # Invalidation triggers (see invalidation map in plan):
  #
  #   homepage_body:  status Δ, view_count_7d Δ, any published post field Δ, destroy, deploy
  #                  (pin Δ handled by PagePosition's own after_commit)
  #   feed_rss:       same triggers as homepage_body (feed content mirrors published posts)
  #   post_show/slug: any non-analytics field Δ, comment Δ, destroy, deploy
  #
  HOMEPAGE_CACHE_KEY = "homepage_body".freeze
  FEED_CACHE_KEY = "feed_rss".freeze
  SHOW_CACHE_KEY_PREFIX = "post_show".freeze

  # Fields that don't affect rendered page content (excluded from negative-filter invalidation).
  # NOTE: view_count_7d IS in this list but has an explicit check for homepage (affects "Most Read" sort).
  ANALYTICS_ONLY_FIELDS = %w[
    updated_at lock_version view_count view_count_7d
    median_time_on_page median_time_on_page_7d view_count_synced_at
  ].freeze

  # Per-outlet show-page cache key. The cached HTML embeds outlet-specific
  # layout (logo, OG image, gate state, theme), so the key MUST include
  # the outlet — otherwise a future change that allows duplicate slugs
  # across newsrooms (or any cache-poisoning vector) would serve the wrong
  # outlet's chrome on a hit. Defaults to Current.outlet for the hot path;
  # raises if no outlet is in scope (jobs, rake tasks must pass outlet_key
  # explicitly so we don't silently produce "post_show:/<slug>" garbage keys).
  def self.show_cache_key(slug, outlet_key = Current.outlet&.outlet_key)
    raise ArgumentError, "show_cache_key requires an outlet_key (Current.outlet is nil — pass one explicitly)" if outlet_key.blank?
    "#{SHOW_CACHE_KEY_PREFIX}:#{outlet_key}/#{slug}"
  end

  # Per-outlet cache-key formatters. App code should normally go through
  # Outlets::PageCache (.read_key for fetching, .invalidate_listings for
  # busting). These low-level helpers stay because tests poke individual
  # cache keys directly to assert invalidation behavior.
  def self.outlet_cache_key(base_key, outlet)
    "#{base_key}:#{outlet.outlet_key}"
  end

  def self.outlet_cache_keys(base_key)
    Outlets::Hosted.all.map { |outlet| outlet_cache_key(base_key, outlet) }
  end

  # Clear all page caches (homepage + all published post show pages).
  def self.clear_all_page_caches
    Outlets::PageCache.invalidate_all
  end

  VISIBILITIES = %w[public].freeze
  STATUSES = %w[draft scheduled published archived rejected hidden].freeze
  GENERATION_STATUSES = %w[manual generating reingesting comparing_versions step_1_urls step_2_discovery step_3_parallel_io step_4_generation phase_1_research phase_2_write phase_3_source_audit phase_3_fact_check fact_checking generated edited failed].freeze

  validates :title, presence: true
  validates :visibility, inclusion: { in: VISIBILITIES }
  validates :status, inclusion: { in: STATUSES }
  validates :generation_status, inclusion: { in: GENERATION_STATUSES }, unless: :writer_editing?
  validate :scheduled_requires_future_date, if: :becoming_scheduled?

  scope :published, -> { where(status: "published") }
  scope :drafts, -> { where(status: "draft") }
  scope :scheduled, -> { where(status: "scheduled") }
  scope :archived, -> { where(status: "archived") }
  scope :rejected, -> { where(status: "rejected") }
  scope :hidden, -> { where(status: "hidden") }
  # publicly_listed: appears in feeds (homepage, channel pages, RSS)
  # Excludes scheduled posts (published_at in the future)
  scope :publicly_listed, -> { published.where("published_at IS NULL OR published_at <= ?", Time.current) }
  # publicly_accessible: can view by direct URL (published or hidden)
  # Excludes scheduled posts (published_at in the future)
  scope :publicly_accessible, -> { where(status: %w[published hidden]).where("published_at IS NULL OR published_at <= ?", Time.current) }
  scope :public_posts, -> { where(visibility: "public") }
  scope :pending_review, -> { where(generation_status: %w[generated edited], status: "draft") }
  scope :generating_or_failed, -> {
    where(generation_status: %w[generating reingesting step_1_urls step_2_discovery step_3_parallel_io step_4_generation phase_1_research phase_2_write phase_3_source_audit phase_3_fact_check fact_checking failed])
  }
  scope :newest_first, -> { order(Arel.sql("COALESCE(posts.display_date, posts.created_at) DESC")) }
  scope :ready_to_publish, -> { scheduled.where("publish_at <= ?", Time.current) }
  # Feed-eligible: only published posts (not archived, rejected, or hidden)
  scope :feed_eligible, -> { publicly_listed }

  # Homepage scopes
  #
  # HOMEPAGE_INCLUDES is the canonical preload tree for any post rendered on
  # public listing pages (homepage, story pages, feeds). Anything that calls
  # `to_param`, `featured_content_media.{card_url,web_url,display_image_url}`,
  # or accesses channels needs this — otherwise you get N+1s on permaslugs and
  # active_storage_attachments (the latter via ContentMedia#attached_file
  # following `duplicate_of`). Reuse via `Post.with_homepage_preloads` or
  # nest under another model's `includes(...)` as `Post::HOMEPAGE_INCLUDES`.
  HOMEPAGE_INCLUDES = [
    :channels,
    :primary_permaslug,
    { featured_content_media: [
      :content_source,
      :highlight_set,
      { file_attachment: { blob: :variant_records } },
      { duplicate_of: { file_attachment: { blob: :variant_records } } }
    ] }
  ].freeze

  scope :with_homepage_preloads, -> { includes(*HOMEPAGE_INCLUDES) }

  scope :for_homepage, ->(newsroom = Current.newsroom) {
    published.where(newsroom: newsroom)
  }

  # Public-facing query scope. Filters to posts in the given outlet's
  # newsroom; defaults to Current.outlet (set per-request by
  # ApplicationController#set_current_outlet). Pass an outlet explicitly
  # in jobs / admin tools / cross-outlet contexts.
  #
  #   Post.for_outlet                          # current request's outlet
  #   Post.for_outlet(Outlets::RootAccess)     # specific outlet
  #   Post.for_outlet.published.newest_first   # composes with other scopes
  #
  # Hot-path optimization: when scoping to the current request's outlet
  # (the common case), use Current.newsroom directly so we don't hit the
  # DB once per scope invocation.
  scope :for_outlet, ->(outlet = Current.outlet) {
    raise ArgumentError, "for_outlet requires an outlet (Current.outlet is nil)" unless outlet
    where(newsroom: (outlet == Current.outlet && Current.newsroom) || outlet.newsroom)
  }

  scope :pinned, -> {
    where(id: PagePosition.where(page: "homepage", positionable_type: "Post").select(:positionable_id))
  }
  scope :most_viewed_7d, -> { order(view_count_7d: :desc) }
  # Match the bundle's root tweet to an XPost via either:
  #   (a) `content_sources.metadata->>'tweet_id' = x_posts.tweet_id`, or
  #   (b) the `x_posts.content_source_id` FK (the historical link).
  # Production has duplicate `content_sources` rows for the same tweet (bundle
  # uses one, XPost FK points at the other) — match (b) misses those, match
  # (a) catches them. Older content lacks `metadata.tweet_id` and only has
  # the FK — match (a) misses those, match (b) catches them. OR is robust
  # to whichever link is present and only fails when both are missing.
  scope :from_x_account, ->(x_account_id) {
    joins(content_bundle: :root_content_source)
      .where(content_sources: { source_type: "tweet" })
      .where(<<~SQL.squish, x_account_id)
        EXISTS (
          SELECT 1 FROM x_posts xp
          WHERE xp.x_account_id = ?
            AND (
              xp.tweet_id = content_sources.metadata->>'tweet_id'
              OR xp.content_source_id = content_sources.id
            )
        )
      SQL
  }
  scope :except_ids, ->(ids) { ids.present? ? where.not(id: ids) : all }
  scope :with_featured_image, -> {
    where.not(featured_content_media_id: nil)
  }


  # Transitional: default to Current.newsroom so callers without explicit
  # newsroom (tests, legacy jobs) don't hit the NOT NULL constraint.
  # Remove once every Post.create!/new site passes newsroom: explicitly.
  before_validation :set_default_newsroom, on: :create

  # Auto-classify manual posts (without content_bundle) into channels via LLM
  after_create_commit :auto_classify_if_manual, unless: :content_bundle

  # Auto-create permaslug from title if none exists
  after_create :create_initial_permaslug
  # Update permaslug when title changes
  after_update :update_permaslug_on_title_change, if: :saved_change_to_title?

  # Sync to RAG when published (async), remove when unpublished/destroyed
  after_commit :queue_rag_sync, on: [:create, :update], if: :should_sync_to_rag?

  after_commit :refresh_newsroom_x_account_post_counts,
    on: [:create, :update, :destroy],
    if: :should_refresh_newsroom_x_account_post_counts?

  # Invalidate homepage cache when posts are published/unpublished or pinned/unpinned
  after_commit :invalidate_homepage_cache, on: [:create, :update, :destroy], if: :should_invalidate_homepage_cache?
  # Invalidate post show cache on non-analytics changes
  after_commit :invalidate_post_show_cache, on: [:update, :destroy], if: :should_invalidate_post_show_cache?
  # Capture old slug before title change so we can invalidate both old and new cache entries
  before_update :capture_old_slug_for_cache, if: :will_save_change_to_title?
  # Cache the slug before destruction - use prepend: true to run BEFORE dependent: :destroy
  before_destroy :cache_slug_for_rag_removal, prepend: true
  after_destroy_commit :remove_from_rag

  # Sync linked article idea status when post generation completes or post is rejected
  after_update_commit :sync_article_idea_status,
    if: -> { !self.class.skip_callbacks_for_import && article_idea_id.present? && (saved_change_to_status? || saved_change_to_generation_status?) }

  def published?
    status == "published"
  end

  def draft?
    status == "draft"
  end

  def archived?
    status == "archived"
  end

  def scheduled?
    status == "scheduled"
  end

  # Returns true only when transitioning TO scheduled status (not FROM it)
  def becoming_scheduled?
    status == "scheduled" && status_changed?
  end

  def rejected?
    status == "rejected"
  end

  def hidden?
    status == "hidden"
  end

  # ─────────────────────────────────────────────────────────
  # Featurable (homepage card rendering)
  # ─────────────────────────────────────────────────────────

  def featured_title = title
  def featured_tldr = tldr
  def featured_image_url = featured_content_media&.display_image_url
  def featured_path = "/posts/#{to_param}"
  def featured_type = :post

  # ─────────────────────────────────────────────────────────
  # Multiple Authors / Byline
  # ─────────────────────────────────────────────────────────

  # Returns ordered array of User objects for the byline.
  # Uses post_authors join table if populated, falls back to single author.
  def byline_authors
    pa = post_authors.loaded? ? post_authors.sort_by(&:position) : post_authors.ordered.includes(:user)
    users = pa.map(&:user)
    users.any? ? users : [author].compact
  end

  # Formatted byline string: "A" / "A and B" / "A, B, and C"
  # Returns byline_override if set (for external contributors without User accounts).
  def byline_text
    return byline_override if byline_override.present?

    names = byline_authors.map { |u| u.name.presence || u.email_address }
    case names.length
    when 0 then nil
    when 1 then names.first
    when 2 then "#{names.first} and #{names.last}"
    else "#{names[0..-2].join(', ')}, and #{names.last}"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Featured Media (Hero) Helpers
  # ─────────────────────────────────────────────────────────

  # Returns the ContentMedia to display as hero (or nil)
  def hero_media
    featured_content_media
  end

  # Is this a video hero? (YouTube or native video)
  def hero_video?
    featured_content_media&.video?
  end

  # Is this a YouTube hero?
  def hero_youtube?
    return false unless featured_content_media
    featured_content_media.youtube? ||
      featured_content_media.content_source&.source_type == "youtube_video"
  end

  # Get YouTube video ID for iframe embed
  def hero_youtube_video_id
    return nil unless hero_youtube?
    featured_content_media.metadata&.dig("video_id") ||
      featured_content_media.content_source&.metadata&.dig("video_id") ||
      YoutubeUrlDetector.extract_video_id(featured_content_media.content_source&.source_url)
  end

  # URL for OG image (uses og_url for proper 1200x630 dimensions, fallback to display_image_url)
  def og_image_url
    return nil unless featured_content_media.present?
    featured_content_media.og_url || featured_content_media.display_image_url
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

  def generation_status_reingesting?
    generation_status == "reingesting"
  end

  # Update cached cost from ApiUsageLog entries correlated to this post's processing runs.
  # Always writes a value (0 if no logs found) so the nil-scan in flush job self-heals.
  def update_cached_cost!
    job_ids = processing_runs.pluck(:job_id).compact
    cost = if job_ids.any?
      ApiUsageLog.where(correlation_id: job_ids).sum(:estimated_cost_cents) || 0
    else
      0
    end
    update_column(:cached_cost_cents, cost)
  end

  # Compute generation tier from processing run metadata.
  # Used by the backfill migration and the ProcessingRunnable hook to update
  # the cached `generation_tier` column. Callers should read the column directly.
  # Returns "quick", "lfg", "mega", "revise", or nil (manual/never generated).
  def compute_generation_tier
    run = processing_runs.where(status: "complete")
            .where(job_type: %w[PostRegenerationJob PostReingestJob])
            .order(completed_at: :desc).first

    # Posts generated by the initial pipeline (ProcessJob) won't have
    # a PostRegenerationJob/PostReingestJob run — default to "lfg".
    unless run
      return "lfg" if generation_status.in?(%w[generated edited])
      return nil
    end

    meta = run.metadata || {}
    if meta["revise"]
      "revise"
    elsif meta["synthesis"].present? && meta["synthesis"] != false
      "mega"
    elsif meta["deep_thinking"]           # new format (ThinkingStrategy)
      "lfg"
    elsif meta["thinking_mode"] == "max_thinking"  # old format (backward compat)
      "lfg"
    else
      "lfg"  # Default is now lfg (all new posts use Opus)
    end
  end

  # Check if post is currently being processed (any processing state)
  PROCESSING_STATUSES = %w[generating reingesting step_1_urls step_2_discovery step_3_parallel_io step_4_generation phase_1_research phase_2_write phase_3_fact_check fact_checking].freeze

  # Statuses that indicate a long-running job should be running but may be stuck.
  # Used by StaleRunCleanupService and admin reingest_all_failed.
  # Excludes fact_checking (short operation) and comparing_versions (transient).
  STUCK_GENERATION_STATUSES = %w[generating reingesting step_1_urls step_2_discovery step_3_parallel_io step_4_generation phase_1_research phase_2_write].freeze

  def generation_processing?
    PROCESSING_STATUSES.include?(generation_status)
  end

  # Check if a writer job is actively editing sections
  def writer_editing?
    generation_status.to_s.match?(/\Awriter_step_\d+_of_\d+\z/)
  end

  # Check if post content is locked for editing (processing or writer job running)
  def content_locked?
    generation_processing? || writer_editing?
  end

  # A freshly-created stub the author hasn't filled in yet — placeholder
  # title and no body. The newsroom preview redirects these to the editor
  # so the author lands in the right place instead of staring at a blank
  # preview. The check is strict (title literally "Untitled" AND empty
  # body) — once the author edits either, this flips to false and the
  # preview renders normally.
  PLACEHOLDER_TITLES = ["", "Untitled"].freeze
  def placeholder?
    PLACEHOLDER_TITLES.include?(title.to_s.strip) && body.to_s.strip.empty?
  end

  # Explicitly invalidate content-related caches (public API for PostWriterJob)
  def invalidate_content_caches!
    invalidate_homepage_cache
    invalidate_post_show_cache
  end

  # Fact-check helpers
  def fact_check_pending?
    structured_content&.dig("fact_check", "status") == "pending_review"
  end

  def fact_check_reviewed?
    fact_check_reviewed_at.present?
  end

  def fact_check_data?
    structured_content&.dig("fact_check", "items").present?
  end

  # Count of actionable + advisory items (for "Apply Factcheck (N)" button)
  def fact_check_issue_count
    items = structured_content&.dig("fact_check", "items")
    return 0 unless items
    items.count { |item| item["type"].in?(%w[actionable advisory]) }
  end

  # Structured content accessors. The writers merge into structured_content
  # so partial updates (just tldr, or just body) don't wipe other keys —
  # this lets forms use `form.text_area :body` instead of the awkward
  # `name: "post[structured_content][body]"` nesting.
  def tldr  = structured_content&.dig("tldr")
  def body  = structured_content&.dig("body")
  def call_to_action = structured_content&.dig("call_to_action")
  def related_links  = structured_content&.dig("related_links") || []

  def tldr=(value)
    self.structured_content = (structured_content || {}).merge("tldr" => value.to_s)
  end

  def body=(value)
    self.structured_content = (structured_content || {}).merge("body" => value.to_s)
  end

  # Reading time in minutes - from structured_content or calculated from body/content
  # Uses ~200 words per minute (average adult reading speed)
  def read_time_minutes
    stored = structured_content&.dig("read_time_minutes")
    return stored if stored.present?

    # Fallback: calculate from body (generated posts) or content (manual posts)
    text = body.presence || content&.to_plain_text
    return nil if text.blank?

    word_count = text.split.length
    minutes = (word_count / 200.0).ceil
    [minutes, 1].max  # Minimum 1 minute
  end

  def has_related_links?
    related_links.present?
  end

  def has_call_to_action?
    call_to_action.present? && call_to_action["text"].present?
  end

  def draft_reviewer_names
    ids = draft_reviewer_ids.presence || []
    return [] if ids.empty?

    User.where(id: ids).order(:name).pluck(:name).compact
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

  def hide!
    update!(status: "hidden")
  end

  def unhide!
    update!(status: "published")
  end

  # Deprecated: use PagePosition::POSITION_NAMES["homepage"] instead
  PINNED_POSITIONS = PagePosition::POSITION_NAMES["homepage"].freeze

  # Legacy class method: delegates to PagePosition
  def self.pinned_by_position
    PagePosition.occupied_positions(page: "homepage")
      .select { |_pos, item| item.is_a?(Post) }
  end

  # ─────────────────────────────────────────────────────────
  # Featured Image Generation
  # ─────────────────────────────────────────────────────────

  # Enqueues featured image generation for this post.
  # Called from ProcessJob, PostReingestJob, PostRegenerationJob after
  # successful generation. Skips only if a previous auto-generation
  # already produced the current featured image.
  def enqueue_featured_image_generation
    if featured_content_media&.metadata&.dig("auto_generated")
      Rails.logger.info("[Post##{id}] Skipping: featured image already auto-generated")
      return
    end
    GenerateFeaturedImageJob.perform_later(id)
    Rails.logger.info("[Post##{id}] Queued featured image generation")
  end

  # ─────────────────────────────────────────────────────────
  # Regeneration & Reingestion
  # ─────────────────────────────────────────────────────────

  # Regenerate post content from existing bundle using AI
  # Preserves Post ID and permaslugs
  # Returns self or raises on error
  def regenerate!
    raise "Cannot regenerate posts without content bundle" unless content_bundle.present?
    PostRegenerationService.new(self).regenerate!
    self
  end

  # Full reingest: re-fetch source content + regenerate
  # Preserves Post ID and permaslugs
  # Uses PostReingestJob for parallel I/O processing
  def reingest!(verbose: false)
    raise "Cannot reingest posts without content bundle" unless content_bundle.present?
    PostReingestJob.perform_now(id)
    reload
  end

  # Can this post be regenerated/reingested?
  def can_regenerate?
    content_bundle.present?
  end

  # Admin bookmark helpers
  def bookmarked_by?(user)
    if post_notes.loaded?
      post_notes.any? { |note| note.author_id == user.id }
    else
      post_notes.exists?(author: user)
    end
  end

  def bookmark_for(user)
    if post_notes.loaded?
      post_notes.find { |note| note.author_id == user.id }
    else
      post_notes.find_by(author: user)
    end
  end

  # Find the root XPost for this post's bundle (if any)
  def root_xpost
    return nil unless content_bundle&.root_content_source

    root_source = content_bundle.root_content_source
    return nil unless root_source.source_type == "tweet"

    tweet_id = root_source.metadata&.dig("tweet_id")
    return nil unless tweet_id

    XPost.find_by(tweet_id: tweet_id)
  end

  def visible_to?(_user)
    true
  end

  # ─────────────────────────────────────────────────────────
  # Draft Review Tokens
  # ─────────────────────────────────────────────────────────

  def self.generate_review_token(post_id:)
    review_verifier.generate({ post_id: post_id }, expires_in: 30.days, purpose: "draft_review")
  end

  def self.verify_review_token(token)
    return nil if token.blank?
    payload = review_verifier.verified(token, purpose: "draft_review")
    return nil unless payload.is_a?(Hash) && payload["post_id"]
    { post_id: payload["post_id"] }
  rescue ActiveSupport::MessageVerifier::InvalidSignature, ArgumentError, TypeError
    nil
  end

  def self.review_verifier
    Rails.application.message_verifier("draft_review")
  end
  private_class_method :review_verifier

  # ─────────────────────────────────────────────────────────
  # User Prompt & Content Additions
  # ─────────────────────────────────────────────────────────

  # user_prompt is stored as plain text (single string)
  def has_user_prompt?
    user_prompt.present?
  end

  def formatted_user_prompt
    user_prompt
  end

  # Extract URLs from revision instructions text
  def extract_urls_from_instructions
    extract_urls_from_text(user_prompt)
  end

  def all_bundles
    [content_bundle, *associated_bundles].compact
  end

  def is_internal_url?(url)
    host = URI.parse(url).host rescue nil
    return false unless host

    site_host = AppConstants.site_host
    host == site_host || host == "www.#{site_host}"
  end

  # Slug-based URLs everywhere. Old slugs still resolve via permaslug history
  # (see update_slug! / find_by_slug_or_permaslug), so mid-session re-titling
  # doesn't invalidate open editor tabs.
  def to_param
    primary_permaslug&.slug || id.to_s
  end

  # Canonical public URL for this post (used in thread prompts, link cards, etc.)
  # Bypass to_param so this stays slug-based even when called in a newsroom request.
  def article_url
    "#{AppConstants.site_base_url}/posts/#{primary_permaslug&.slug || id}"
  end

  # Get the current primary slug
  def slug
    permaslugs.find_by(primary: true)&.slug
  end

  # Update the post's primary slug, preserving old slugs
  # Old permaslugs continue working so old URLs don't break
  def update_slug!(new_slug)
    current_slug = permaslugs.find_by(primary: true)&.slug
    return if new_slug == current_slug
    Permaslug.create_primary_for_post!(self, new_slug)
  end

  # Find a post by any of its permaslugs. Chainable — when called on a
  # scoped relation (e.g. `newsroom.posts.find_by_slug(slug)`), the scope
  # is inherited so cross-newsroom posts are not returned. Callers that
  # need a newsroom-scoped lookup MUST call this through the relation;
  # plain `Post.find_by_slug` is unscoped and crosses newsroom boundaries.
  def self.find_by_slug(slug)
    joins(:permaslugs).where(permaslugs: { slug: slug }).first
  end

  # Accepts a permaslug OR a numeric ID. Slugs can't be purely numeric
  # (Permaslug#slug_not_purely_numeric) so the two namespaces don't collide.
  # Used by the public posts#show to resolve both /posts/trump-tariffs and
  # /posts/1883 — the controller 301-redirects IDs to the canonical slug.
  # Chainable: `newsroom.posts.find_by_slug_or_permaslug(slug)` scopes both
  # the slug join and the numeric-id fallback to the newsroom.
  def self.find_by_slug_or_permaslug(slug)
    find_by_slug(slug) || (slug.to_s.match?(/\A\d+\z/) ? find_by(id: slug) : nil)
  end

  private

  def scheduled_requires_future_date
    if publish_at.blank?
      errors.add(:publish_at, "is required when scheduling a post")
    elsif publish_at <= Time.current
      errors.add(:publish_at, "must be in the future for scheduled posts")
    end
  end


  def sync_article_idea_status
    return unless article_idea

    if status == "rejected"
      article_idea.update!(status: "skipped")
    elsif generation_status == "generated" && article_idea.generating?
      article_idea.update!(status: "generated")
    end
  end

  def should_sync_to_rag?
    return false if self.class.skip_callbacks_for_import

    # Sync if status or content changed (not just analytics fields like view counts)
    column_changed = (saved_changes.keys - ANALYTICS_ONLY_FIELDS).any?

    # ActionText content is stored in a separate table, check its saved_changes separately
    action_text_changed = content.saved_changes.include?("body")

    saved_change_to_status? || (published? && (column_changed || action_text_changed))
  end

  def queue_rag_sync
    if published?
      SyncPostToRagJob.perform_later(id)
    else
      # Unpublished (including hidden) - remove from RAG synchronously
      BlogPostRagService.new(self).remove
    end
  rescue => e
    Rails.logger.error("Post#queue_rag_sync failed: #{e.message}")
  end

  def cache_slug_for_rag_removal
    @cached_slug_for_rag = slug
    # Capture outlet_key too so invalidate_post_show_cache (after_commit on
    # destroy) can clear THIS post's cache key even though the newsroom
    # association may have detached by then. Without this, destroying a
    # post leaves an orphan cache entry to live until TTL.
    @cached_outlet_key_for_destroy = newsroom&.outlet_module
  end

  def remove_from_rag
    BlogPostRagService.new(self, cached_slug: @cached_slug_for_rag).remove
  rescue => e
    Rails.logger.error("Post#remove_from_rag failed: #{e.message}")
  end

  def auto_classify_if_manual
    return if post_classifications.any?
    AutoClassifyPostJob.perform_later(id)
  end

  def create_initial_permaslug
    return if permaslugs.any?
    slug = Permaslug.generate_slug(title)
    Permaslug.create_primary_for_post!(self, slug)
  end

  def update_permaslug_on_title_change
    new_slug = Permaslug.generate_slug(title)
    return if new_slug == slug  # Don't update if slug would be the same
    Permaslug.create_primary_for_post!(self, new_slug)
  end

  def should_invalidate_homepage_cache?
    return false if self.class.skip_callbacks_for_import
    return true if destroyed?
    return true if saved_change_to_status?
    # Pin changes are handled by PagePosition's own after_commit callback
    return true if saved_change_to_view_count_7d?  # Affects "Most Read" sorting
    # Any non-analytics change on a published post (title, image, etc.)
    return true if published? && (saved_changes.keys - ANALYTICS_ONLY_FIELDS).any?
    false
  end

  def should_invalidate_post_show_cache?
    return true if destroyed?
    (saved_changes.keys - ANALYTICS_ONLY_FIELDS).any?
  end

  # Guard for the after_commit refresh below. We only need to recount when:
  # - the record is being destroyed (a post leaving the chain decrements)
  # - content_bundle_id changed (post entering, leaving, or moving between chains)
  # Skipping all other updates avoids a 3-table JOIN on every analytics sync.
  def should_refresh_newsroom_x_account_post_counts?
    destroyed? || saved_change_to_content_bundle_id?
  end

  def refresh_newsroom_x_account_post_counts
    return unless newsroom_id
    bundle_ids = [content_bundle_id, previous_changes["content_bundle_id"]&.first].compact.uniq
    return if bundle_ids.empty?
    x_account_ids = ContentBundle.where(id: bundle_ids)
      .joins(root_content_source: :x_post)
      .pluck("x_posts.x_account_id")
      .uniq
    return if x_account_ids.empty?
    NewsroomXAccount.where(newsroom_id: newsroom_id, x_account_id: x_account_ids)
      .find_each(&:recalculate_posts_count!)
  end

  def invalidate_homepage_cache
    Outlets::PageCache.invalidate_listings
    # Each story belongs to ONE newsroom (its own, not necessarily the
    # post's). Eager-load story.newsroom to invalidate exactly one cache
    # key per story instead of one per (story × outlet).
    StoryPost.where(post_id: id).includes(story: :newsroom).each do |sp|
      next unless sp.story&.newsroom
      Outlets::PageCache.invalidate_story_show(sp.story_id, sp.story.newsroom.outlet_module)
    end
  rescue => e
    Rails.logger.error("Post#invalidate_homepage_cache failed: #{e.message}")
  end

  def invalidate_post_show_cache
    slug_val = destroyed? ? @cached_slug_for_rag : slug
    # On destroy the newsroom association may have rolled off, so we use
    # the outlet_key captured in cache_slug_for_rag_removal (before_destroy).
    outlet_key = destroyed? ? @cached_outlet_key_for_destroy : newsroom&.outlet_module
    Outlets::PageCache.invalidate_post_show(slug_val, outlet_key)
    if @old_slug_for_cache.present? && @old_slug_for_cache != slug_val
      Outlets::PageCache.invalidate_post_show(@old_slug_for_cache, outlet_key)
    end
  rescue => e
    Rails.logger.error("Post#invalidate_post_show_cache failed: #{e.message}")
  end

  def capture_old_slug_for_cache
    @old_slug_for_cache = slug
  end

  def set_default_newsroom
    return if newsroom.present?
    self.newsroom = Current.newsroom || begin
      Sentry.capture_message(
        "Post created without explicit newsroom — falling back to Newsroom.default",
        level: :warning,
        extra: { backtrace: caller(0, 8) }
      ) if defined?(Sentry)
      Newsroom.default
    end
  end
end
