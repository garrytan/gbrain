# frozen_string_literal: true

# AI Video Clip Generation Pipeline
#
# STATE MACHINE (idempotent transitions)
# =======================================
#
# pending ──→ processing_urls ──→ transcribing ──→ researching ──→ scripting
#                                                                      │
#          ┌───────────────────────────────────────────────────────────┘
#          ▼
#   review_script (PAUSE — admin edits prompt, then submits)
#          │
#          ▼
#   mosaic_queued ──→ mosaic_processing ──→ completed
#          │                  │
#          └── failed ◄───────┘    (any step can fail)
#
# All transitions check current state — skip if already past (idempotent).
#
class VideoGen < ApplicationRecord
  # == Data Documentation ==
  # Video generation job using Mosaic API. Pipeline: script → clips → captions.
  #
  # == Status Lifecycle ==
  # pending | processing_urls | transcribing | researching | scripting | review_script | mosaic_queued | mosaic_processing | completed | failed
  #
  # == Key Columns ==
  # topic: string.
  # instructions: text.
  # source_urls: text (nullable).
  # created_by_id: integer.
  # status: string.
  # use_rough_cut: boolean.
  # use_captions: boolean.
  # research_output: jsonb (nullable).
  # video_script: jsonb (nullable).
  # script_prompt: text (nullable).
  # mosaic_agent_id: string (nullable).
  # mosaic_run_id: string (nullable).
  # mosaic_metadata: jsonb (nullable).
  # review_status: string.
  # reviewed_by_id: integer (nullable).
  # reviewed_at: datetime (nullable).
  # last_error: text (nullable).
  # error_count: integer.
  # async_job_type: string (nullable).
  # async_job_started_at: datetime (nullable).
  # x_post_id: integer (nullable).
  # post_id: integer (nullable).

  include UrlExtraction

  STATUSES = %w[
    pending processing_urls transcribing researching scripting review_script
    mosaic_queued mosaic_processing completed failed
  ].freeze

  REVIEW_STATUSES = %w[pending approved rejected].freeze

  # Ordered for pipeline progression checks
  STATUS_ORDER = STATUSES.each_with_index.to_h.freeze

  belongs_to :created_by, class_name: "User"
  belongs_to :reviewed_by, class_name: "User", optional: true
  belongs_to :x_post, optional: true
  belongs_to :post, optional: true

  has_many :video_gen_sources, dependent: :destroy
  has_many :content_media, through: :video_gen_sources

  has_many :input_sources, -> { where(role: "input") }, class_name: "VideoGenSource"
  has_many :input_media, through: :input_sources, source: :content_media

  has_many :output_sources, -> { where(role: "output") }, class_name: "VideoGenSource"
  has_many :output_media, through: :output_sources, source: :content_media

  validates :instructions, presence: true

  before_validation :set_default_topic
  validates :status, inclusion: { in: STATUSES }
  validates :review_status, inclusion: { in: REVIEW_STATUSES }

  scope :active, -> { where.not(status: %w[completed failed]) }
  scope :completed, -> { where(status: "completed") }
  scope :failed, -> { where(status: "failed") }
  scope :for_x_post, ->(xpost_id) { where(x_post_id: xpost_id) }

  # Extract URLs from instructions and store in source_urls
  def extract_urls!
    self.source_urls = extract_urls_from_text(instructions)
    save!
  end

  # ─── Idempotent state transitions ──────────────────────────

  # Atomic: only one concurrent caller wins the transition
  def transition_to!(new_status)
    return if status == new_status
    return if past_status?(new_status) && new_status != "failed"

    rows = self.class.where(id: id).where.not(status: new_status)
                .update_all(status: new_status, updated_at: Time.current)
    reload if rows > 0
    rows > 0
  end

  # Atomic: SQL increment avoids read-then-write race on error_count
  def fail!(error_message)
    self.class.where(id: id).update_all(
      status: "failed",
      last_error: error_message,
      error_count: Arel.sql("error_count + 1"),
      updated_at: Time.current
    )
    reload
  end

  def past_status?(target)
    STATUS_ORDER.fetch(status, -1) >= STATUS_ORDER.fetch(target, 99)
  end

  # ─── Review ────────────────────────────────────────────────

  def approve!(user)
    update!(review_status: "approved", reviewed_by: user, reviewed_at: Time.current)
  end

  def reject!(user)
    update!(review_status: "rejected", reviewed_by: user, reviewed_at: Time.current)
  end

  # ─── Query helpers ─────────────────────────────────────────

  def processing?
    !%w[pending completed failed review_script].include?(status)
  end

  def retryable?
    status == "failed"
  end

  def awaiting_review?
    status == "review_script"
  end

  private

  def set_default_topic
    return if topic.present?
    return if instructions.blank?

    # Use first non-URL, non-blank line from instructions
    first_line = instructions.lines.map(&:strip).find { |l| l.present? && !l.start_with?("http") }
    self.topic = first_line&.truncate(100) || "Video Gen"
  end
end
