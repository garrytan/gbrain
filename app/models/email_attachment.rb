# Inbound email attachment from Resend, re-hosted on S3.
#
# State machine:
#   pending → downloading → processing → complete
#      │          │             │
#      └──────────┴─────────────┴──→ error (error_count++, max 3)
#
class EmailAttachment < ApplicationRecord
  # == Data Documentation ==
  # EmailAttachment.
  #
  # == Key Columns ==
  # user_reply_id: integer.
  # resend_attachment_id: string.
  # filename: string.
  # content_type: string.
  # byte_size: integer (nullable).
  # extracted_text: text (nullable).
  # visual_description: text (nullable).
  # processing_status: string.
  # last_error: string (nullable).
  # error_count: integer.
  # processed_at: datetime (nullable).

  MAX_RETRIES = 3

  PROCESSING_STATUSES = %w[pending downloading processing complete error].freeze

  belongs_to :user_reply

  # Test env uses :test (Disk); prod uses :amazon. See ContentMedia.
  has_one_attached :file, service: (Rails.env.test? ? :test : :amazon)

  validates :resend_attachment_id, presence: true, uniqueness: true
  validates :filename, presence: true
  validates :content_type, presence: true
  validates :processing_status, inclusion: { in: PROCESSING_STATUSES }

  scope :pending, -> { where(processing_status: "pending") }
  scope :complete, -> { where(processing_status: "complete") }
  scope :needs_processing, -> { where(processing_status: %w[pending error]).where("error_count < ?", MAX_RETRIES) }

  def image?
    content_type&.start_with?("image/")
  end

  def pdf?
    content_type == "application/pdf"
  end

  # CDN URL for the original file
  def public_url
    return nil unless file.attached?
    CdnUrlService.url(file.blob.key)
  end

  # CDN URL for the 1200px display variant (images only)
  def large_url
    return nil unless file.attached? && image?
    CdnUrlService.url(file.variant(:large).processed.key)
  rescue => e
    Rails.logger.warn "[EmailAttachment] Failed to generate large_url for #{id}: #{e.message}"
    public_url
  end

  # Single method for AI prompt formatting (DRY — called from ResponsePromptBuilder)
  def prompt_description
    if visual_description.present?
      desc = "#{filename}: #{visual_description}"
      desc += "\n  Text in image: #{extracted_text.truncate(500)}" if extracted_text.present?
      desc
    elsif extracted_text.present?
      "#{filename}: contains text: #{extracted_text.truncate(500)}"
    else
      "#{filename} (#{content_type})"
    end
  end

  # --- Status transitions ---

  def mark_downloading!
    update!(processing_status: "downloading")
  end

  def mark_processing!
    update!(processing_status: "processing")
  end

  def mark_complete!
    update!(processing_status: "complete", processed_at: Time.current)
  end

  def mark_error!(error)
    update!(
      processing_status: "error",
      last_error: error.is_a?(Exception) ? "#{error.class}: #{error.message}" : error.to_s,
      error_count: error_count + 1
    )
  end

  def retriable?
    error_count < MAX_RETRIES
  end
end
