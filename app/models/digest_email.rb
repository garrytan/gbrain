class DigestEmail < ApplicationRecord
  STATUSES = %w[pending generating generated approved sending sent skipped failed].freeze

  belongs_to :digest_run
  belongs_to :user
  has_many :digest_replies, dependent: :destroy

  validates :status, inclusion: { in: STATUSES }

  scope :by_status, ->(status) { where(status: status) }
  scope :approved, -> { where(status: "approved") }
  scope :pending_review, -> { where(status: "generated") }

  # Returns final subject if edited, otherwise generated subject
  def subject
    final_subject.presence || generated_subject
  end

  # Returns final body if edited, otherwise generated body
  def body
    final_body.presence || generated_body
  end

  # Has this email been edited from the original generation?
  def edited?
    final_body.present?
  end

  # Compute unified diff between generated and final text.
  # Stores result in `diff` column.
  def compute_diff!
    return unless edited?

    diff_text = Diffy::Diff.new(
      generated_body.to_s,
      final_body.to_s,
      context: 3
    ).to_s(:text)

    update!(diff: diff_text)
  end

  def mark_generating!
    update!(status: "generating")
  end

  def mark_generated!(attrs = {})
    update!(attrs.merge(status: "generated", generated_at: Time.current))
  end

  def mark_approved!
    update!(status: "approved", approved_at: Time.current)
  end

  def mark_sent!
    update!(status: "sent", sent_at: Time.current)
  end

  def mark_skipped!
    update!(status: "skipped")
  end

  def mark_failed!(error)
    update!(status: "failed", error_message: error.to_s.truncate(1000))
  end

  # Reset edits back to generated text
  def reset_to_generated!
    update!(final_subject: nil, final_body: nil, diff: nil)
  end

  # Cost estimate for this email based on token counts
  def estimated_cost
    return nil unless input_tokens && output_tokens
    # Haiku pricing: $0.25/MTok input, $1.25/MTok output
    (input_tokens * 0.25 / 1_000_000.0) + (output_tokens * 1.25 / 1_000_000.0)
  end
end
