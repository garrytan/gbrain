class ContentSource < ApplicationRecord
  # == Data Documentation ==
  # Articles, tweets, PDFs, videos, and other content ingested for RAG. Central to the
  # content pipeline. Gets crawled, chunked into ContentChunks with embeddings, and
  # bundled into ContentBundles for post generation.
  #
  # == Status Lifecycle: crawl_status ==
  # pending → crawling → crawled → processing → complete
  #                    ↘ error (retries up to max_retry_count, then permanent failure)
  # Stuck detection: crawling/processing for > stuck_threshold_hours → crawl_stuck scope
  #
  # == Status Lifecycle: extraction_status ==
  # pending → complete (all OK)
  #         ↘ text_only (text OK, images failed)
  #         ↘ images_only (images OK, text failed — rare)
  #         ↘ failed (nothing worked)
  #
  # == Key Columns ==
  # source_type: Enum (Rails 7+). Values: tweet, article, blog_post, pdf_document,
  #   youtube_video, uploaded_image, ai_generated_image, writing_sample,
  #   instagram_post, tiktok_video, threads_post. ARTICLE_TYPES = [article, blog_post].
  # crawl_status: Enum. Values: pending, crawling, crawled, processing, complete, error.
  # extraction_status: Enum. PDF-specific. Values: pending, text_only, images_only, complete, failed.
  # source_url: String. Original URL of the content.
  # title: String. Content title (extracted during crawl).
  # author: String. Author name (extracted during crawl).
  # raw_content: Text. Original content as fetched.
  # clean_content: Text. Processed/cleaned content for RAG.
  # generated_summary: Text. LLM-generated summary for long documents (>20k words).
  # word_count: Integer. Set during crawl, not recalculated.
  # content_hash: String. SHA hash of content for dedup.
  # metadata: JSONB {og_image: String?, og_title: String?, paywall_blocked: Boolean?, ...}.
  #   Stores scraped metadata from crawl.
  # error_metadata: JSONB {error_class: String, error_message: String, backtrace: [String]}.
  # garrylist_worthy: Boolean, nullable. THREE-STATE: true=worthy, false=not worthy, nil=unevaluated.
  # affinity_score: Integer (-100..100). Relevance/quality score.
  # affinity_reasoning: Text. LLM reasoning for the affinity score.
  # author_expertise: String. LLM-assessed expertise level of the author.
  # publication_type: String. Type of publication (news, opinion, etc.).
  # conversation_id: String. X thread conversation ID (groups tweet threads).
  # parent_content_source_id: FK → ContentSource (self-ref). Parent in thread/reply chain.
  # thread_position: Integer. Position in tweet thread (0-based).
  # in_reply_to_tweet_id: String. X API tweet ID this is replying to.
  # relationship_type: String. How this relates to parent (reply, quote, etc.).
  # organization_id: FK → Organization, nullable.
  # publication_id: FK → Publication, nullable.
  # writer_id: FK → User (non-standard). Denormalized from X account chain. The writer/author.
  # pdf_hosted_file_id: FK → PdfHostedFile, nullable. S3-hosted PDF.
  # pdf_page_count: Integer. Number of pages (PDF only).
  # pdf_extraction_method: String. Method used (mistral_ocr, etc.).
  # search_vector: tsvector. Full-text search index (auto-maintained by Postgres trigger).
  # scored_at: Timestamp. When affinity scoring ran.
  # classified_at: Timestamp. When channel classification ran.
  # last_fetched_at: Timestamp. When content was last crawled.
  # last_embedded_at: Timestamp. When chunks were last embedded.
  # last_attempted_at: Timestamp. When crawl was last attempted (for stuck detection).
  # body_images_processed_at: Timestamp. When inline images were processed via OCR.
  # error_count: Integer. Cumulative crawl failure count.
  # last_error: Text. Most recent error message.
  #
  # == Quirks ==
  # - garrylist_worthy is THREE-STATE: true/false/nil where nil = unevaluated
  # - writer_id → User is denormalized from X account chain, not a direct author FK
  # - search_vector is auto-maintained by a Postgres trigger, don't set manually
  # - ARTICLE_TYPES constant groups article + blog_post for shared behavior
  # - enum :crawl_status uses prefix: :crawl (methods are crawl_pending?, crawl_crawling?, etc.)
  # - enum :extraction_status uses prefix: :extraction
  #
  # == Non-Standard FKs ==
  # writer_id → User (denormalized from X account → SocialConnection → User)
  # parent_content_source_id → ContentSource (self-ref, tweet thread parent)
  # newsroom_id → Newsroom. Per-newsroom independent ingestion pipelines —
  #   the same source URL ingested by GL and RA produces two rows, one per
  #   newsroom. Composite unique index on (source_url, newsroom_id) replaces
  #   the global source_url uniqueness in Schema C.
  #   EXCEPTION: writing_sample source_type. Writing samples are per-user
  #   voice training content (managed in Odo) and stay newsroom-agnostic.
  #   They are backfilled to GL but the partial unique index excludes them
  #   from composite uniqueness — the existing global index continues to
  #   enforce source_url uniqueness for writing_samples after Schema C.

  include Chunkable

  # All source types that are articles (crawled via Firecrawl, processed for media/OCR)
  # Use this constant instead of enumerating types - avoids forgetting one
  ARTICLE_TYPES = %w[article blog_post].freeze

  # All document types (PDFs, etc.)
  DOCUMENT_TYPES = %w[pdf_document].freeze

  # Media content types (YouTube videos, etc.)
  MEDIA_TYPES = %w[youtube_video tiktok_video].freeze

  belongs_to :newsroom, optional: true # Will become NOT NULL in Schema C
  belongs_to :publication, optional: true
  belongs_to :writer, optional: true
  belongs_to :organization, optional: true
  belongs_to :parent_content_source, class_name: "ContentSource", optional: true
  has_many :child_content_sources, class_name: "ContentSource",
           foreign_key: :parent_content_source_id, dependent: :nullify
  has_many :content_chunks, dependent: :destroy
  # Links TO this content (when this is an article)
  has_many :tweet_links, foreign_key: :linked_content_id, dependent: :destroy
  has_many :linking_tweets, through: :tweet_links, source: :tweet

  # Links FROM this content (when this is a tweet)
  has_many :outgoing_tweet_links, class_name: "TweetLink", foreign_key: :tweet_id, dependent: :destroy
  has_many :linked_articles, through: :outgoing_tweet_links, source: :linked_content
  has_many :content_bundle_items, dependent: :destroy
  has_many :content_bundles, through: :content_bundle_items
  has_many :content_media, class_name: "ContentMedia", dependent: :destroy
  has_one :x_post, dependent: :nullify  # Reverse of XPost.belongs_to :content_source
  has_one :article_analysis, dependent: :destroy
  has_one_attached :archived_screenshot
  belongs_to :pdf_hosted_file, optional: true

  before_validation :canonicalize_url
  before_validation :default_newsroom_for_unscoped_creates

  # Trigger chunking/unchunking when worthiness changes
  after_commit :sync_chunks_on_worthiness_change, on: :update,
               if: :saved_change_to_garrylist_worthy?

  # Propagate worthiness to bundle items when this root becomes worthy
  after_commit :propagate_worthiness_to_bundle_items, on: :update,
               if: -> { saved_change_to_garrylist_worthy? && garrylist_worthy? }

  validates :source_url, presence: true
  # Per-newsroom uniqueness for non-writing_sample types: same URL is OK
  # across newsrooms, not within a newsroom. Enforced at DB by
  # idx_content_sources_url_newsroom (partial composite unique).
  validates :source_url, uniqueness: { scope: :newsroom_id }, unless: :writing_sample?
  # Writing samples keep global uniqueness (per-user voice content, not
  # per-newsroom). Enforced at DB by idx_content_sources_writing_sample_url.
  validates :source_url, uniqueness: true, if: :writing_sample?
  validates :source_type, presence: true
  validates :affinity_score, inclusion: { in: -100..100 }, allow_nil: true

  enum :source_type, {
    tweet: "tweet",
    article: "article",         # All external crawled content (news, substack, etc.)
    blog_post: "blog_post",     # Our own published posts synced to RAG
    pdf_document: "pdf_document", # PDF documents extracted via Mistral OCR
    youtube_video: "youtube_video", # YouTube videos with transcripts
    uploaded_image: "uploaded_image", # Manually uploaded images for posts
    ai_generated_image: "ai_generated_image", # AI-generated images (DALL-E 3)
    writing_sample: "writing_sample", # Writing samples for voice extraction
    instagram_post: "instagram_post", # Instagram posts/reels/IGTV
    tiktok_video: "tiktok_video",     # TikTok videos
    threads_post: "threads_post"      # Threads posts
  }

  SOCIAL_MEDIA_TYPES = %w[instagram_post tiktok_video threads_post].freeze

  enum :crawl_status, {
    crawl_pending: "pending",
    crawling: "crawling",
    crawled: "crawled",
    crawl_processing: "processing",
    crawl_complete: "complete",
    crawl_error: "error"
  }, prefix: :crawl

  # PDF extraction status (handles partial failures)
  enum :extraction_status, {
    extraction_pending: "pending",      # Not started
    extraction_text_only: "text_only",  # Text succeeded, images failed
    extraction_images_only: "images_only", # Images succeeded, text failed (rare)
    extraction_complete: "complete",    # Everything succeeded
    extraction_failed: "failed"         # Nothing worked
  }, prefix: :extraction

  # Recovery scopes (use DB string values for where clauses)
  scope :crawl_errored, -> { where(crawl_status: "error") }
  scope :crawl_retriable, -> { crawl_errored.where("error_count < ?", AppConstants.max_retry_count) }
  scope :crawl_failed_permanently, -> { crawl_errored.where("error_count >= ?", AppConstants.max_retry_count) }
  scope :crawl_stuck, -> { where(crawl_status: %w[crawling processing])
                            .where("last_attempted_at < ?", AppConstants.stuck_threshold_hours.hours.ago) }

  scope :embedded, -> { where.not(last_embedded_at: nil) }
  scope :needs_embedding, -> { where(last_embedded_at: nil) }
  scope :by_type, ->(type) { where(source_type: type) }
  scope :scored, -> { where.not(affinity_score: nil) }
  scope :needs_scoring, -> { where(affinity_score: nil) }
  scope :by_affinity, -> { order(affinity_score: :desc) }
  scope :in_conversation, ->(conv_id) { where(conversation_id: conv_id) }
  scope :thread_ordered, -> { order(thread_position: :asc) }
  scope :tweets, -> { where(source_type: :tweet) }
  scope :articles, -> { where(source_type: ARTICLE_TYPES) }
  scope :classified, -> { where.not(classified_at: nil) }
  scope :unclassified, -> { where(classified_at: nil) }
  scope :pdfs, -> { where(source_type: :pdf_document) }
  scope :documents, -> { where(source_type: DOCUMENT_TYPES) }
  scope :youtube_videos, -> { where(source_type: :youtube_video) }
  scope :media_sources, -> { where(source_type: MEDIA_TYPES) }
  scope :instagram_posts, -> { where(source_type: :instagram_post) }
  scope :tiktok_videos, -> { where(source_type: :tiktok_video) }
  scope :threads_posts, -> { where(source_type: :threads_post) }
  scope :social_media, -> { where(source_type: SOCIAL_MEDIA_TYPES) }
  # Note: This scope uses word_count as a rough filter since we can't run TokenCounter
  # in SQL. The actual needs_summary? check uses token counting for accuracy.
  # Using word_count * 1.3 as rough estimate (tokens ≈ words * 1.3)
  scope :needs_summary, -> {
    # 2000 tokens ÷ 1.3 ≈ 1538 words, round down to 1500 for safety
    where(generated_summary: nil).where("word_count > ?", 1500)
  }

  # Check if this is an article type (crawled, has body images, etc.)
  def article?
    source_type.in?(ARTICLE_TYPES)
  end

  # Check if this is a PDF document
  def pdf?
    source_type == "pdf_document"
  end

  # Check if this is any document type
  def document?
    source_type.in?(DOCUMENT_TYPES)
  end

  # Check if this is a YouTube video
  def youtube?
    source_type == "youtube_video"
  end

  # Check if this is a media type (YouTube, etc.)
  def media_source?
    source_type.in?(MEDIA_TYPES)
  end

  # Check if this is a manually uploaded image
  def uploaded_image?
    source_type == "uploaded_image"
  end

  # Get video ID for YouTube sources
  # Falls back to extracting from source_url if metadata is empty (handles edge cases
  # where source was created without metadata, e.g., during URL normalization)
  def youtube_video_id
    return nil unless youtube?
    metadata&.dig("video_id") || YoutubeUrlDetector.extract_video_id(source_url)
  end

  # Check if document is long enough to need summarization.
  # Uses token counting for accuracy (word count is unreliable for mixed content).
  def needs_summary?
    return false if has_valid_summary?
    TokenCounter.needs_summary?(raw_content)
  end

  # Check if summary exists and is actually usable (not error messages or garbled LLM output).
  # Delegates to ContentSummarizer.valid_summary? — single source of truth for summary validation.
  def has_valid_summary?
    ContentSummarizer.valid_summary?(generated_summary)
  end

  # Summarize content if over threshold (DRY method - single source of truth)
  def summarize_if_needed!(verbose: false)
    return unless needs_summary?
    ContentSummarizer.new(self, verbose: verbose).summarize!
  end

  def to_s
    title || source_url
  end

  def embedded?
    last_embedded_at.present?
  end

  # Override Chunkable concern - chunk when garrylist_worthy with content.
  # This includes: tweets, articles, pdf_documents, youtube_videos (all with transcripts/content).
  # Blog posts are excluded - handled separately by BlogPostRagService.
  def chunkable?
    garrylist_worthy? && raw_content.present? && !blog_post?
  end

  # Override Chunkable concern - only queue chunking when content actually changes.
  # We don't use never_chunked? check because that would queue jobs on every update
  # until the source is chunked. Instead, we rely on worthiness-change callback.
  def should_queue_chunking?
    return false unless chunkable?
    saved_change_to_raw_content?
  end

  def needs_refresh?
    return true if last_fetched_at.nil?
    last_fetched_at < 1.week.ago
  end

  def effective_organization
    organization || publication&.organization
  end

  def inherited_affinity_score
    effective_organization&.gl_affinity_score || 0
  end

  def needs_scoring?
    affinity_score.nil?
  end

  # ai_readable_content fallback chain — the single source of truth for what gets chunked.
  # Every source type must return clean, structured text suitable for embedding.
  #
  #   article:       clean_content ──► ArticleContentCleanerService.clean(raw) ──► raw_content
  #   blog_post:     raw_content (≥200) ──► Post#body ──► Post#content (ActionText) ──► raw_content
  #   pdf_document:  clean_pdf_content(raw_content)
  #   youtube_video: clean_transcript(raw_content)
  #   tweet:         raw_content (already clean, short)
  #   all others:    raw_content
  #
  def ai_readable_content
    case source_type
    when "article"
      clean_content.presence || ArticleContentCleanerService.clean(raw_content.to_s)
    when "blog_post"
      return raw_content if raw_content.present? && raw_content.length >= 200
      post = Post.find_by(id: metadata&.dig("post_id"))
      if post
        body = post.body.presence || post.content&.to_plain_text
        body.present? ? "#{post.title}\n\n#{body}" : raw_content
      else
        raw_content
      end
    when "pdf_document"
      clean_pdf_content(raw_content.to_s)
    when "youtube_video"
      clean_transcript(raw_content.to_s)
    else
      raw_content
    end
  end

  def garry_content?
    source_type == "tweet" && metadata&.dig("author_username") == "garrytan"
  end

  def tweet?
    source_type == "tweet"
  end

  def part_of_thread?
    conversation_id.present? && thread_position.present?
  end

  def has_quoted_content?
    relationship_type == "quote" && parent_content_source.present?
  end

  def thread_tweets
    return ContentSource.none unless conversation_id.present?
    ContentSource.in_conversation(conversation_id).thread_ordered
  end

  def is_self_reply?
    return false unless tweet? && metadata.present?
    in_reply_to_user = metadata["in_reply_to_user_id"]
    author_id = metadata["author_id"]
    in_reply_to_user.present? && in_reply_to_user == author_id
  end

  # ─────────────────────────────────────────────────────────
  # Crawl Status Transitions
  # ─────────────────────────────────────────────────────────

  def mark_crawling!
    update!(crawl_status: :crawling, last_attempted_at: Time.current)
  end

  def mark_crawled!
    update!(crawl_status: :crawled, last_attempted_at: Time.current)
  end

  def mark_crawl_processing!
    update!(crawl_status: :crawl_processing, last_attempted_at: Time.current)
  end

  def mark_crawl_complete!
    update!(crawl_status: :crawl_complete, last_error: nil, last_attempted_at: Time.current)
  end

  def mark_crawl_error!(error_message, metadata: nil)
    update!(
      crawl_status: :crawl_error,
      last_error: error_message.to_s.truncate(5000),
      error_count: error_count + 1,
      last_attempted_at: Time.current,
      error_metadata: metadata || {}
    )
  end

  def reset_crawl_for_retry!
    update!(crawl_status: :crawl_pending, last_error: nil, error_metadata: {})
  end

  def crawl_retriable?
    crawl_crawl_error? && error_count < AppConstants.max_retry_count
  end

  def crawl_failed_permanently?
    crawl_crawl_error? && error_count >= AppConstants.max_retry_count
  end

  # Canonicalize a URL for consistent storage and lookup
  # Removes trailing slashes, tracking params, normalizes host
  def self.canonicalize_url(url)
    return url if url.blank?

    begin
      uri = URI.parse(url.strip)

      # Normalize scheme to https
      uri.scheme = "https" if uri.scheme == "http"

      # Lowercase the host
      uri.host = uri.host&.downcase

      # Remove www. prefix
      uri.host = uri.host&.sub(/^www\./, "")

      # Remove trailing slash from path (but keep root path as /)
      if uri.path.present? && uri.path != "/" && uri.path.end_with?("/")
        uri.path = uri.path.chomp("/")
      end

      # Remove tracking parameters
      if uri.query.present?
        params = URI.decode_www_form(uri.query)
        clean_params = params.reject do |key, _|
          # UTM parameters (Google Analytics campaign tracking)
          key.start_with?("utm_") ||
          # Click IDs from ad platforms
          %w[fbclid gclid dclid msclkid yclid twclid li_fat_id igshid].include?(key) ||
          # Social/referral tracking
          %w[ref source taid].include?(key) ||
          # Session/visitor IDs
          %w[sid ss st_rid].include?(key) ||
          # Mailchimp
          key.start_with?("mc_") ||
          # Google Analytics client IDs
          %w[_ga _gl _gid].include?(key)
        end
        uri.query = clean_params.any? ? URI.encode_www_form(clean_params) : nil
      end

      # Remove fragment
      uri.fragment = nil

      uri.to_s
    rescue URI::InvalidURIError
      url # Return original if parsing fails
    end
  end

  # Find a ContentSource by URL within the given newsroom (canonicalizes first).
  # Per-newsroom independent pipelines: same URL ingested by GL and RA gives
  # two different rows, so every lookup must be newsroom-scoped.
  #
  # newsroom: defaults to Current.newsroom (set in HTTP requests). For
  # background jobs and rake tasks, pass newsroom: explicitly.
  #
  # Transitional fallback: when no newsroom is resolvable, falls back to
  # Newsroom.default (GL) and emits a Sentry breadcrumb so we can track
  # un-audited callers. The hard raise (ArgumentError) lands in a follow-up
  # commit after every caller threads newsroom through.
  #
  # For writing_sample lookups (per-user voice content, newsroom-agnostic),
  # use find_writing_sample_by_url instead.
  def self.find_by_url(url, newsroom: nil)
    effective_newsroom = resolve_newsroom_for_lookup(newsroom, called_from: "find_by_url")
    find_by(source_url: canonicalize_url(url), newsroom_id: effective_newsroom.id)
  end

  # Check if URL exists in the given newsroom (canonicalizes first).
  # Same contract as find_by_url.
  def self.url_exists?(url, newsroom: nil)
    effective_newsroom = resolve_newsroom_for_lookup(newsroom, called_from: "url_exists?")
    exists?(source_url: canonicalize_url(url), newsroom_id: effective_newsroom.id)
  end

  # Writing samples are per-user voice training content, not per-newsroom.
  # The composite unique index excludes them; uniqueness is enforced
  # globally by idx_content_sources_writing_sample_url.
  def self.find_writing_sample_by_url(url)
    find_by(source_url: canonicalize_url(url), source_type: "writing_sample")
  end

  # Resolve newsroom for a per-newsroom lookup. Order: explicit kwarg →
  # Current.newsroom → Newsroom.default (GL) with a Sentry breadcrumb for
  # the un-audited caller. The default fallback exists during the lookup-
  # audit transition; a follow-up commit replaces it with a hard raise
  # once every job/rake-context caller threads newsroom explicitly.
  def self.resolve_newsroom_for_lookup(newsroom, called_from:)
    return newsroom if newsroom
    return Current.newsroom if Current.newsroom

    Rails.logger.warn(
      "[ContentSource.#{called_from}] called without newsroom (Current.newsroom is nil); falling back to GL. " \
      "Caller: #{caller_locations(2, 1)&.first}"
    )
    if defined?(Sentry)
      Sentry.add_breadcrumb(
        Sentry::Breadcrumb.new(
          category: "content_source.lookup",
          message: "find_by_url without newsroom",
          level: "warning",
          data: { caller: caller_locations(2, 1)&.first.to_s }
        )
      )
    end
    Newsroom.default
  end
  private_class_method :resolve_newsroom_for_lookup

  # Sanitize metadata from external API input.
  # Allows only flat key-value pairs (no nested objects/arrays), caps at 50 keys.
  def self.sanitize_metadata(raw)
    return {} if raw.blank?
    hash = raw.respond_to?(:to_unsafe_h) ? raw.to_unsafe_h : raw.to_h
    hash.select { |k, v| k.is_a?(String) && [String, Numeric, TrueClass, FalseClass, NilClass].any? { |t| v.is_a?(t) } }
        .first(50).to_h
  end

  # Affinity label and display helpers
  # Used by SearchKnowledgeTool, PostPromptBuilder, ContentBundleFormatter, NewsExplorerTool
  AFFINITY_LABELS = {
    (75..100)   => "strongly aligned",
    (25..74)    => "aligned",
    (-24..24)   => "neutral",
    (-74..-25)  => "opposed",
    (-100..-75) => "strongly opposed"
  }.freeze

  def self.affinity_label(score)
    score = (score || 0).to_i
    AFFINITY_LABELS.find { |range, _| range.include?(score) }&.last || "neutral"
  end

  def self.affinity_display(score)
    "Affinity: #{score || 0} (#{affinity_label(score)})"
  end

  # Contextual chunk header for embedding quality.
  # Prepended to chunk text BEFORE embedding (not stored in chunk_text).
  # Gives the embedding model context about the source document.
  def chunk_header
    parts = []
    parts << case source_type
             when "tweet" then "[Tweet]"
             when "article" then "[Article]"
             when "blog_post" then "[Garry's List]"
             when "pdf_document" then "[PDF]"
             when "youtube_video" then "[YouTube]"
             when "instagram_post" then "[Instagram]"
             when "tiktok_video" then "[TikTok]"
             when "threads_post" then "[Threads]"
             else "[#{source_type.humanize}]"
    end
    parts << "\"#{title.truncate(80)}\"" if title.present?
    parts << "by #{author}" if author.present?
    parts << "— #{publication.name}" if publication&.name.present?
    parts << "@#{metadata&.dig('author_username')}" if tweet? && metadata&.dig("author_username").present?
    parts << published_at.strftime("%b %Y") if published_at.present?
    parts.join(" ")
  end

  private

  def canonicalize_url
    self.source_url = self.class.canonicalize_url(source_url)
  end

  # Soft-fallback for un-audited creates during the per-newsroom rollout:
  # if a caller forgets to set newsroom_id, default to GL and emit a Sentry
  # breadcrumb so we can find them. Code A audited the known callers; the
  # remaining surfaces are tests/fixtures and any new code.
  # Removed once all creates pass newsroom explicitly (post Commit 10).
  def default_newsroom_for_unscoped_creates
    return unless new_record?
    return if newsroom_id.present? || newsroom.present?

    if defined?(Sentry)
      Sentry.add_breadcrumb(
        Sentry::Breadcrumb.new(
          category: "content_source.create",
          message: "ContentSource created without newsroom — defaulting to GL",
          level: "warning",
          data: { source_url: source_url, source_type: source_type, caller: caller_locations(2, 1)&.first.to_s }
        )
      )
    end
    self.newsroom = Newsroom.default
  end

  def sync_chunks_on_worthiness_change
    return if blog_post?  # Blog posts handled by BlogPostRagService
    ChunkContentJob.perform_later(self.class.name, id)
  end

  def propagate_worthiness_to_bundle_items
    # Find bundles where this source is the root and propagate worthiness.
    # Uses update_all for efficiency + batch-enqueues ChunkContentJob to preserve RAG indexing.
    ContentBundle.where(root_content_source_id: id).find_each do |bundle|
      updated_ids = bundle.content_sources.where(garrylist_worthy: [nil, false]).pluck(:id)
      next if updated_ids.empty?
      ContentSource.where(id: updated_ids).update_all(garrylist_worthy: true)
      # Mirror the blog_post? guard from sync_chunks_on_worthiness_change — BlogPostRagService owns those
      chunkable_ids = updated_ids - ContentSource.where(id: updated_ids, source_type: :blog_post).pluck(:id)
      chunkable_ids.each { |source_id| ChunkContentJob.perform_later("ContentSource", source_id) }
    end
  end

  # Clean PDF content: remove page numbers, headers/footers, excessive whitespace
  def clean_pdf_content(text)
    text
      .gsub(/^Page \d+ of \d+\s*$/i, "")     # "Page X of Y"
      .gsub(/^\d+\s*$/m, "")                  # Bare page numbers
      .gsub(/^[-_=]{3,}\s*$/m, "")            # Horizontal rules
      .gsub(/\n{3,}/, "\n\n")                 # Collapse excessive newlines
      .strip
  end

  # Clean transcript: remove timestamps, filler annotations, normalize whitespace,
  # and insert sentence boundaries for unpunctuated auto-captions.
  def clean_transcript(text)
    text
      .gsub(/\[\d+:\d+(?::\d+)?\]\s*/, "")   # [0:15] or [1:30:45] timestamps
      .gsub(/\(\d+:\d+(?::\d+)?\)\s*/, "")   # (0:15) timestamps
      .gsub(/\d+:\d+(?::\d+)?\s+/, "")        # Bare timestamps at line start
      .gsub(/\[(pause|laughter|music|applause|background[^\]]*)\]/i, "") # filler
      .then { |t| add_sentence_boundaries(t) }
      .gsub(/  +/, " ")                        # Multi-spaces
      .gsub(/\n{3,}/, "\n\n")                 # Collapse excessive newlines
      .strip
  end

  # Insert periods at likely sentence boundaries in unpunctuated transcript text.
  # Only fires on text that's clearly unpunctuated (<2% period ratio).
  # Heuristic: lowercase-to-uppercase transitions mid-line suggest new sentences.
  def add_sentence_boundaries(text)
    period_ratio = text.count(".").to_f / [text.split(/\s+/).size, 1].max
    return text if period_ratio > 0.02

    text.gsub(/([a-z])(\s+)([A-Z])/) { "#{$1}.#{$2}#{$3}" }
  end
end
