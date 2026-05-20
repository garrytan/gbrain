require "ostruct"

class ContentMedia < ApplicationRecord
  # == Data Documentation ==
  # Media asset (image, video, audio) attached to content. Handles OCR and transcription.
  #
  # == Key Columns ==
  # content_hash: string (nullable).
  # content_source_id: integer.
  # deleted_at: datetime (nullable).
  # duplicate_of_id: integer (nullable).
  # error_count: integer.
  # error_metadata: jsonb (nullable).
  # extracted_text: text (nullable).
  # last_attempted_at: datetime (nullable).
  # last_error: text (nullable).
  # media_type: string.
  # metadata: jsonb (nullable).
  # ocr_completed_at: datetime (nullable).
  # original_url: string (nullable).
  # position: integer.
  # processing_status: string.
  # s3_key: string (nullable).
  # source_id: string (nullable).
  # thumbnail_id: integer (nullable).
  # visual_description: text (nullable).
  # generated_summary: text (nullable).
  # taken_down_at: datetime (nullable).
  # analysis_completed_at: datetime (nullable).
  # research_instructions: text (nullable).
  # analysis_status: string (nullable).
  # analysis_started_at: datetime (nullable).
  # transcript_segments: jsonb (nullable).

  self.table_name = "content_media"

  # ═══════════════════════════════════════════════════════════════════════════
  # WARNING: NEVER call file.purge or file.purge_later on ContentMedia!
  #
  # ContentMedia blobs are the source of truth for all media in the system.
  # Other models (like Post.featured_image) should create COPIES of the data,
  # not share the blob. If you need to remove a featured_image, purge that
  # attachment (it has its own blob copy), never purge ContentMedia.file.
  #
  # Use soft_delete! instead of destroy to preserve the blob.
  # ═══════════════════════════════════════════════════════════════════════════

  belongs_to :content_source

  # RAG indexing: media with extracted_text can have content chunks
  has_many :content_chunks, dependent: :destroy

  # Highlighting: non-destructive highlight overlay (1:1, unique index enforced)
  has_one :highlight_set, dependent: :destroy

  # Deduplication: duplicates point to the original (which has the S3 file)
  belongs_to :duplicate_of, class_name: "ContentMedia", optional: true
  has_many :duplicates, class_name: "ContentMedia", foreign_key: :duplicate_of_id

  # Video thumbnail: videos have a linked photo for their thumbnail
  belongs_to :thumbnail, class_name: "ContentMedia", optional: true
  has_one :thumbnail_for, class_name: "ContentMedia", foreign_key: :thumbnail_id

  # IMPORTANT: Never call file.purge! See warning at top of class.
  # Test env uses :test (Disk) — explicit :amazon would otherwise upload to
  # the prod bucket from every test run that creates a ContentMedia.
  has_one_attached :file, service: (Rails.env.test? ? :test : :amazon) do |attachable|
    attachable.variant :large, resize_to_limit: [1200, 1200]
    attachable.variant :medium, resize_to_limit: [800, 800]
    attachable.variant :thumb, resize_to_limit: [300, 300]
    attachable.variant :card, resize_to_limit: [400, 400], format: :jpeg  # Homepage cards, thumbs, emails
    attachable.variant :ocr, resize_to_limit: [1500, 1500]  # Ensures <5MB for Claude API
    attachable.variant :og, resize_to_fill: [1200, 630], format: :jpeg, preprocessed: true
  end

  # Create a ContentMedia from an uploaded file (shared by PostsController and HighlighterController).
  # Returns the created ContentMedia with file attached.
  # Does NOT handle dedup, bundle linking, or job enqueuing — callers handle those.
  def self.create_from_upload!(file:, uploaded_by:, newsroom:, title: nil, metadata: {})
    # Validate magic bytes for images (videos are passed through — format is validated by ffmpeg downstream)
    io = file.respond_to?(:tempfile) ? file.tempfile : file
    header = io.read(12)
    io.rewind

    media_type = if file.content_type.start_with?("video/")
      :video
    else
      unless ImageFormatDetector.detect(header)
        raise ArgumentError, "Unsupported image format. Accepted: JPEG, PNG, GIF, WebP, AVIF"
      end
      :photo
    end

    source = ContentSource.create!(
      newsroom: newsroom,
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      title: title || file.original_filename,
      crawl_status: :crawl_complete,
      metadata: { "uploaded_by" => uploaded_by }.merge(metadata)
    )
    media = source.content_media.create!(
      media_type: media_type,
      processing_status: :downloaded,
      metadata: { "source" => "manual_upload" }
    )

    media.file.attach(
      io: file.respond_to?(:tempfile) ? file.tempfile : file,
      filename: file.original_filename,
      content_type: file.content_type
    )

    media
  end

  # Size threshold for resizing before OCR (Claude API limit)
  MAX_OCR_FILE_SIZE = 5.megabytes
  MAX_OCR_DIMENSION = 8000  # Claude Vision max dimension in pixels

  before_validation :ensure_source_id
  before_save :clear_summary_if_transcript_changed

  enum :media_type, {
    photo: "photo",
    video: "video",
    animated_gif: "animated_gif",
    youtube: "youtube",
    pdf_page: "pdf_page",    # Individual PDF page images
    pdf_chart: "pdf_chart"   # Extracted charts/graphs from PDFs
  }

  enum :processing_status, {
    pending: "pending",
    downloading: "downloading",
    downloaded: "downloaded",
    processing_ocr: "processing_ocr",
    processing_transcription: "processing_transcription",
    processing_summary: "processing_summary",
    complete: "complete",
    error: "error"
  }, prefix: :status

  validates :media_type, presence: true
  validates :position, presence: true

  # Soft delete + takedown: exclude deleted and taken-down records by default
  default_scope { where(deleted_at: nil, taken_down_at: nil).order(position: :asc) }

  scope :photos, -> { where(media_type: :photo) }
  scope :videos, -> { where(media_type: [:video, :animated_gif, :youtube]) }
  scope :youtube, -> { where(media_type: :youtube) }
  scope :pdf_media, -> { where(media_type: [:pdf_page, :pdf_chart]) }
  scope :pdf_charts, -> { where(media_type: :pdf_chart) }
  scope :needs_ocr, -> { where(media_type: [:photo, :pdf_chart]).where(ocr_completed_at: nil) }
  scope :needs_transcript, -> { videos.where(ocr_completed_at: nil) }

  # Photos + videos with thumbnails (for featured image selection)
  scope :with_displayable_image, -> {
    where(media_type: :photo)
      .or(where(media_type: [:video, :animated_gif]).where("metadata->>'preview_image_url' IS NOT NULL"))
  }
  scope :with_extracted_text, -> { where.not(extracted_text: nil) }
  scope :originals, -> { where(duplicate_of_id: nil) }
  scope :duplicates_only, -> { where.not(duplicate_of_id: nil) }
  scope :deleted, -> { unscoped.where.not(deleted_at: nil) }
  scope :with_deleted, -> { unscoped }
  scope :taken_down, -> { unscoped.where.not(taken_down_at: nil).where(deleted_at: nil) }
  scope :include_taken_down, -> { unscope(where: :taken_down_at) }

  # Recovery scopes (use DB string values for where clauses)
  scope :errored, -> { where(processing_status: "error") }
  scope :retriable, -> { errored.where("error_count < ?", AppConstants.max_retry_count) }
  scope :failed_permanently, -> { errored.where("error_count >= ?", AppConstants.max_retry_count) }
  scope :stuck, -> { where(processing_status: %w[downloading processing_ocr processing_transcription])
                      .where("last_attempted_at < ?", AppConstants.stuck_threshold_hours.hours.ago) }

  def ocr_completed?
    ocr_completed_at.present?
  end

  def needs_text_extraction?
    extracted_text.blank? && ocr_completed_at.nil?
  end

  # ─────────────────────────────────────────────────────────
  # Analysis
  # ─────────────────────────────────────────────────────────

  def analysis_completed?
    analysis_completed_at.present?
  end

  def needs_analysis?
    !analysis_completed? && (extracted_text.present? || generated_summary.present? || visual_description.present?)
  end

  # Read/write analysis data from metadata JSONB
  def analysis_data
    metadata&.dig("analysis")
  end

  def analysis_data=(data)
    self.metadata = (metadata || {}).merge("analysis" => data)
  end

  # Full un-truncated transcript for admin display
  def full_transcript
    extracted_text
  end

  # Source URL from parent content source
  def source_url
    content_source&.source_url
  end

  # ─────────────────────────────────────────────────────────
  # Status Transitions
  # ─────────────────────────────────────────────────────────

  def mark_downloading!
    update!(processing_status: :downloading, last_attempted_at: Time.current)
  end

  def mark_downloaded!
    update!(processing_status: :downloaded, last_attempted_at: Time.current)
  end

  def mark_processing_ocr!
    update!(processing_status: :processing_ocr, last_attempted_at: Time.current)
  end

  def mark_processing_transcription!
    update!(processing_status: :processing_transcription, last_attempted_at: Time.current)
  end

  def mark_processing_summary!
    update!(processing_status: :processing_summary, last_attempted_at: Time.current)
  end

  def mark_complete!
    update!(processing_status: :complete, last_error: nil, last_attempted_at: Time.current)
  end

  def mark_error!(error_message, metadata: nil)
    # HTTP 4xx errors are permanent — resource doesn't exist or is forbidden, retrying won't help
    new_count = if error_message.to_s.match?(/HTTP 4\d{2}/)
      AppConstants.max_retry_count
    else
      error_count + 1
    end

    update!(
      processing_status: :error,
      last_error: error_message.to_s.truncate(5000),
      error_count: new_count,
      last_attempted_at: Time.current,
      error_metadata: metadata || {}
    )
  end

  def reset_for_retry!
    update!(processing_status: :pending, last_error: nil, error_metadata: {})
  end

  def retriable?
    status_error? && error_count < AppConstants.max_retry_count
  end

  def failed_permanently?
    status_error? && error_count >= AppConstants.max_retry_count
  end

  def image?
    photo?
  end

  def video?
    media_type.in?(%w[video animated_gif youtube])
  end

  # Was this media created by AI image generation?
  # Checks metadata first (no query), falls back to content_source association.
  def ai_generated?
    metadata&.dig("source") == "ai_generated" ||
      content_source&.source_type == "ai_generated_image"
  end

  # MIME type from the ActiveStorage blob (e.g., "image/jpeg", "video/mp4").
  # Returns nil if no file attached. Handles duplicates via attached_file → original.file.
  def content_type
    attached_file&.content_type
  end

  # ─────────────────────────────────────────────────────────
  # Token Budget Accessors
  # ─────────────────────────────────────────────────────────

  # Token budget caps (simple per-item approach)
  TRANSCRIPT_TOKEN_CAP = 2000  # ~1500 words
  OCR_TOKEN_CAP = 500         # ~375 words

  # Returns visual description (no truncation - naturally short from Claude Vision)
  def displayable_visual_description
    visual_description
  end

  # Returns transcript: validated summary if available, else full (with token cap)
  def displayable_transcript
    summary = ContentSummarizer.valid_summary?(generated_summary) ? generated_summary : nil
    content = summary || extracted_text
    TokenCounter.truncate_to_tokens(content, TRANSCRIPT_TOKEN_CAP)
  end

  # Returns OCR text with token cap (OCR can be noisy)
  def displayable_ocr_text
    TokenCounter.truncate_to_tokens(extracted_text, OCR_TOKEN_CAP)
  end

  # Summarize transcript if needed (mirrors ContentSource#summarize_if_needed!)
  def summarize_transcript_if_needed!(verbose: false)
    return unless video? && extracted_text.present? && generated_summary.blank?
    return unless TokenCounter.needs_summary?(extracted_text)

    # Duck-type interface for ContentSummarizer. Required methods:
    #   - ai_readable_content (text to summarize)
    #   - source_type, title, id (logging/prompt context)
    #   - needs_summary? (gate check)
    transcript_source = OpenStruct.new(
      id: "ContentMedia:#{id}",
      raw_content: extracted_text,
      ai_readable_content: extracted_text,
      source_type: "video_transcript",
      title: content_source&.title || "Video transcript",
      needs_summary?: true
    )

    summarizer = ContentSummarizer.new(transcript_source, verbose: verbose)
    update!(generated_summary: summarizer.generate_summary)
  end

  # Returns URL suitable for display (thumbnail for videos, web-optimized for photos).
  # Uses CDN (CloudFront) when available, falls back to original_url.
  # Highlight_set composited files are handled in cdn_variant_url (used by web_url).
  def display_image_url
    if video? && thumbnail.present?
      thumbnail.display_image_url
    elsif video? && metadata&.dig("preview_image_url")
      # Fallback to metadata URL if thumbnail not yet downloaded
      metadata["preview_image_url"]
    elsif attached_file&.attached?
      web_url || public_url  # Prefer web-optimized variant, fall back to original CDN URL
    else
      original_url
    end
  end

  # Can this media be used as a featured image?
  def displayable_as_image?
    photo? || (video? && (thumbnail.present? || metadata&.dig("preview_image_url").present?))
  end

  # Get the ContentMedia to use for featured image (self for photos, thumbnail for videos)
  def featured_image_media
    video? && thumbnail.present? ? thumbnail : self
  end

  # S3 key using stable identifiers (not DB IDs)
  # Format: content_media/{source_id}.{ext}
  # source_id varies by content type:
  #   - Twitter: media_id (e.g., "2011657446205566976")
  #   - YouTube: video_id (e.g., "dQw4w9WgXcQ")
  #   - Articles/Other: UUID (e.g., "a1b2c3d4-e5f6-...")
  def generate_s3_key
    ext = file_extension
    return nil unless ext  # No file for YouTube
    "content_media/#{source_id}.#{ext}"
  end

  def file_extension
    case media_type
    when "photo" then original_url&.match(/\.(jpg|jpeg|png|gif|webp)/i)&.[](1) || "jpg"
    when "video", "animated_gif" then "mp4"
    when "youtube" then nil  # No file stored for YouTube
    when "pdf_chart", "pdf_page" then file&.attached? ? file.content_type&.split("/")&.last || "png" : "png"
    end
  end

  # Check if this is a duplicate (no file, points to original)
  def duplicate?
    duplicate_of_id.present?
  end

  # Get the original media (self if not a duplicate)
  def original
    duplicate_of || self
  end

  # ─────────────────────────────────────────────────────────
  # Unified accessors (work for both originals and duplicates)
  # ─────────────────────────────────────────────────────────

  # Get the attached file (from original if this is a duplicate)
  def attached_file
    original.file
  end

  # Get the URL to access the file
  def file_url
    return nil unless attached_file.attached?
    Rails.application.routes.url_helpers.rails_blob_url(attached_file, only_path: true)
  end

  # Get the public S3 URL (if using public bucket)
  # Uses ActiveStorage blob key for actual file location
  def s3_url
    return nil unless attached_file.attached?
    bucket = Rails.application.credentials.dig(:aws, :bucket)
    return nil if bucket.blank?
    "https://#{bucket}.s3.amazonaws.com/#{attached_file.blob.key}"
  end

  # Get CloudFront CDN URL (preferred for public content)
  def cdn_url
    return nil unless attached_file.attached?
    CdnUrlService.url(attached_file.blob.key)
  end

  # Best available URL: CDN if configured, otherwise S3, otherwise original
  def public_url
    cdn_url || s3_url || original_url
  end

  # Get media metadata (dimensions, alt_text, etc. from original)
  def media_metadata
    original.metadata || {}
  end

  # ─────────────────────────────────────────────────────────
  # Image Variants (stored in S3)
  # ─────────────────────────────────────────────────────────

  # Get a processed variant URL (generates and stores in S3 if not already)
  # Usage: content_media.variant_url(:large)
  def variant_url(size = :large)
    return nil unless photo? && attached_file.attached?
    return nil unless size.in?([:large, :medium, :thumb, :card, :ocr, :og, :web])

    Rails.application.routes.url_helpers.rails_storage_proxy_url(
      attached_file.variant(size).processed,
      only_path: false
    )
  rescue ActiveStorage::InvariableError
    # File type doesn't support variants (e.g., SVG)
    s3_url
  end

  # Get OG (Open Graph) variant URL for social sharing (1200x630)
  # Returns CDN URL when CloudFront is configured
  # For videos, delegates to thumbnail's og_url
  def og_url
    cdn_variant_url({ resize_to_fill: [1200, 630], format: :jpeg }, delegate_method: :og_url)
  end

  # Get web-optimized variant URL (1200px max, format-preserving compression)
  # Returns CDN URL when CloudFront is configured
  # For videos, delegates to thumbnail's web_url
  #
  #   web_url
  #       │
  #       └── cdn_variant_url(web_variant_transforms)
  #               │
  #               ├── JPEG? → quality: 80 (lossy, typically 150-300KB)
  #               └── PNG?  → quality: 95 (zlib level 9, adaptive filter 5)
  #
  def web_url
    cdn_variant_url(web_variant_transforms, delegate_method: :web_url)
  end

  # Get card-optimized variant URL (400px, JPEG for smaller file sizes)
  # Used for homepage cards, thumbnails, and email images.
  # Returns CDN URL when CloudFront is configured.
  # For videos, delegates to thumbnail's card_url.
  def card_url
    cdn_variant_url(card_variant_transforms, delegate_method: :card_url)
  end

  # Backwards compatibility — 3 callers use email_url (digests, user_email_helper, admin)
  alias_method :email_url, :card_url

  # Pre-process and store a variant in S3
  # Returns the variant object
  def process_variant!(size)
    return nil unless photo? && attached_file.attached?
    attached_file.variant(size).processed
  end

  # Pre-generate the web-optimized variant in S3.
  # Called by PreprocessWebVariantJob after file attachment.
  # Safe to call multiple times — .processed is a no-op if variant exists.
  def preprocess_web_variant!
    return nil unless photo? && attached_file.attached?
    attached_file.variant(**web_variant_transforms).processed
  rescue ActiveStorage::InvariableError, ActiveStorage::FileNotFoundError
    nil
  end

  # Pre-generate the card-optimized variant (400px JPEG) in S3.
  # Called by PreprocessWebVariantJob after file attachment.
  # Safe to call multiple times — .processed is a no-op if variant exists.
  def preprocess_card_variant!
    return nil unless photo? && attached_file.attached?
    attached_file.variant(**card_variant_transforms).processed
  rescue ActiveStorage::InvariableError, ActiveStorage::FileNotFoundError
    nil
  end

  # Check if file needs resizing for OCR (>5MB or >8000px dimension)
  def needs_resize_for_ocr?
    return false unless (photo? || pdf_chart?) && attached_file.attached?

    # Check file size
    return true if attached_file.blob.byte_size > MAX_OCR_FILE_SIZE

    # Check dimensions (Claude Vision limit)
    metadata = attached_file.blob.metadata
    width = metadata["width"].to_i
    height = metadata["height"].to_i
    return true if width > MAX_OCR_DIMENSION || height > MAX_OCR_DIMENSION

    false
  end

  # Get image data for OCR (resized if necessary)
  # Returns [image_bytes, content_type]
  # Works for photos AND pdf_chart images
  def image_data_for_ocr
    return nil unless (photo? || pdf_chart?) && attached_file.attached?

    if needs_resize_for_ocr?
      # Use the :ocr variant (1500px max)
      variant = attached_file.variant(:ocr).processed
      data = variant.download
      [data, detect_image_format(data)]
    else
      data = attached_file.download
      [data, ImageFormatDetector.detect(data) || attached_file.content_type || "image/jpeg"]
    end
  end

  # ─────────────────────────────────────────────────────────
  # Soft Delete
  # ─────────────────────────────────────────────────────────

  def deleted?
    deleted_at.present?
  end

  def soft_delete!
    update!(deleted_at: Time.current)
  end

  def restore!
    update!(deleted_at: nil)
  end

  # Override destroy to soft delete instead
  def destroy
    soft_delete!
  end

  def destroy!
    soft_delete!
  end

  # ─────────────────────────────────────────────────────────
  # Takedown
  #
  #   takedown!
  #       │
  #       ├── SET taken_down_at = Time.current
  #       ├── TakedownHash.find_or_create_by!(content_hash:)
  #       │     └── skip if content_hash nil (YouTube, undownloaded)
  #       └── Post.where(featured_content_media_id: id)
  #             .update_all(featured_content_media_id: nil,
  #                         updated_at: Time.current)
  #
  #   undo_takedown!
  #       ├── CLEAR taken_down_at
  #       └── DELETE TakedownHash for this content_hash
  #
  # ─────────────────────────────────────────────────────────

  def taken_down?
    taken_down_at.present?
  end

  # ─── Takedown flow ───────────────────────────────────────
  #
  #   takedown!(media_A)
  #     ├─ SET taken_down_at on self
  #     ├─ CREATE TakedownHash (if content_hash present)
  #     ├─ PROPAGATE: SET taken_down_at on all siblings with same hash
  #     └─ CLEAR featured_content_media_id on posts using self OR siblings
  #
  #   undo_takedown!(media_A)
  #     ├─ CLEAR taken_down_at on self
  #     ├─ DELETE TakedownHash
  #     └─ PROPAGATE: CLEAR taken_down_at on all siblings with same hash
  #
  def takedown!
    transaction do
      update!(taken_down_at: Time.current)

      # Collect sibling IDs for bulk operations
      sibling_ids = if content_hash.present?
        TakedownHash.find_or_create_by!(content_hash: content_hash) do |th|
          th.content_media = self
        end

        ContentMedia.unscoped
          .where(content_hash: content_hash)
          .where.not(id: id)
          .where(taken_down_at: nil)
          .pluck(:id)
      else
        []
      end

      # Propagate takedown to siblings
      if sibling_ids.any?
        ContentMedia.unscoped.where(id: sibling_ids)
          .update_all(taken_down_at: Time.current)
      end

      # Clear featured on self + all siblings in one query
      Post.where(featured_content_media_id: [id] + sibling_ids)
          .update_all(featured_content_media_id: nil, updated_at: Time.current)
    end
  end

  def undo_takedown!
    transaction do
      update!(taken_down_at: nil)

      if content_hash.present?
        TakedownHash.where(content_hash: content_hash).delete_all

        # Propagate undo to siblings
        ContentMedia.unscoped
          .where(content_hash: content_hash)
          .where.not(id: id)
          .where.not(taken_down_at: nil)
          .update_all(taken_down_at: nil)
      end
    end
  end

  # ─────────────────────────────────────────────────────────
  # Purge Protection
  # ─────────────────────────────────────────────────────────

  # NEVER purge ContentMedia files - they are source of truth.
  # This method exists to catch accidental purge attempts.
  def purge_file!
    raise "DANGER: Never purge ContentMedia files! Use soft_delete! instead. " \
          "If you need to remove a Post.featured_image, purge that (it has its own blob copy)."
  end

  private

  # Shared helper: resolve an ActiveStorage variant to a CloudFront CDN URL.
  # Used by og_url, web_url, and card_url to avoid duplicating the guard/delegate/rescue pattern.
  #
  #   cdn_variant_url(transforms, delegate_method:)
  #       │
  #       ├── video? → delegate to thumbnail.send(delegate_method)
  #       ├── guard: photo? && cloudfront?
  #       ├── source: highlight_set.composited_file || attached_file
  #       ├── source.variant(**transforms).processed
  #       ├── CdnUrlService.url(variant.key)
  #       └── rescue InvariableError/FileNotFoundError → cdn_url
  #
  def cdn_variant_url(transforms, delegate_method:)
    if video? && thumbnail.present?
      return thumbnail.send(delegate_method)
    end

    return nil unless photo?
    return nil unless CdnUrlService.enabled?

    # Use composited (highlighted) file when available, otherwise original
    source_file = if highlight_set&.composited_file&.attached?
      highlight_set.composited_file
    elsif attached_file.attached?
      attached_file
    end
    return nil unless source_file

    begin
      variant = source_file.variant(**transforms).processed
      CdnUrlService.url(variant.key)
    rescue ActiveStorage::InvariableError, ActiveStorage::FileNotFoundError
      cdn_url
    end
  end

  # Format-aware quality settings for web-optimized variants.
  # ImageMagick interprets -quality differently per format:
  #   JPEG: lossy quality 0-100 (80 = good balance, typically 150-300KB at 1200px)
  #   PNG:  two-digit number — tens=zlib level, ones=filter (95 = level 9, adaptive filter 5)
  def web_variant_transforms
    { resize_to_limit: [1200, 1200], format: :jpeg, quality: 80 }
  end

  # 400px JPEG card variant — used for homepage cards, thumbnails, and emails.
  # Always JPEG for smaller file sizes at this display size.
  def card_variant_transforms
    { resize_to_limit: [400, 400], format: :jpeg, quality: 80 }
  end

  # Generate a UUID for source_id if not provided (for non-Twitter media)
  def ensure_source_id
    self.source_id ||= SecureRandom.uuid
  end

  # Clear stale summary when transcript changes
  def clear_summary_if_transcript_changed
    if extracted_text_changed? && generated_summary.present?
      self.generated_summary = nil
    end
  end
end
