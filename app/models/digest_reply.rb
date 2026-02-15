class DigestReply < ApplicationRecord
  PROCESSING_STATUSES = %w[pending processed failed].freeze

  belongs_to :digest_email
  belongs_to :user

  validates :raw_body, presence: true
  validates :processing_status, inclusion: { in: PROCESSING_STATUSES }

  scope :pending, -> { where(processing_status: "pending") }
  scope :processed, -> { where(processing_status: "processed") }
  scope :unread, -> { where(admin_read_at: nil) }

  def mark_processed!(memories = [])
    update!(processing_status: "processed", extracted_memories: memories)
  end

  def mark_failed!(error = nil)
    update!(processing_status: "failed")
  end
end
