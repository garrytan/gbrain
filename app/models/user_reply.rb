class UserReply < ApplicationRecord
  # == Data Documentation ==
  # UserReply.
  #
  # == Key Columns ==
  # user_email_id: integer (nullable).
  # user_id: integer (nullable).
  # raw_body: text.
  # extracted_body: text (nullable).
  # from_email: string (nullable).
  # subject: string (nullable).
  # message_id: string (nullable).
  # in_reply_to: string (nullable).
  # extracted_memories: jsonb (nullable).
  # processing_status: string (nullable).
  # received_at: datetime (nullable).
  # admin_read_at: datetime (nullable).
  # conversation_id: integer (nullable).
  # inbox_status: string (nullable).
  # to_addresses: jsonb (nullable).
  # cc_addresses: jsonb (nullable).
  # html_body: text (nullable).
  # resend_email_id: string (nullable).

  self.table_name = "user_replies"

  PROCESSING_STATUSES = %w[pending processed failed].freeze
  INBOX_STATUSES = %w[pending needs_review generating approved responded skipped].freeze

  belongs_to :user_email, optional: true
  belongs_to :user, optional: true
  has_many :email_attachments, dependent: :destroy
  has_many :follow_ups, dependent: :destroy

  # Backward-compat aliases for old DigestReply references
  alias_method :digest_email, :user_email
  alias_method :digest_email=, :user_email=

  def digest_email_id
    user_email_id
  end

  def digest_email_id=(val)
    self.user_email_id = val
  end
  has_one :response_email, -> { where.not(status: %w[sent bounced]).order(created_at: :desc) },
          class_name: "UserEmail", foreign_key: :in_response_to_reply_id, dependent: :nullify

  validates :raw_body, presence: true
  validates :processing_status, inclusion: { in: PROCESSING_STATUSES }
  validates :inbox_status, inclusion: { in: INBOX_STATUSES }, allow_nil: true

  scope :pending, -> { where(processing_status: "pending") }
  scope :processed, -> { where(processing_status: "processed") }
  scope :unread, -> { where(admin_read_at: nil) }
  scope :needs_review, -> { where(inbox_status: "needs_review") }
  scope :inbox_actionable, -> { needs_review.joins(:response_email) }

  before_create :inherit_conversation_id
  after_create :ensure_conversation_id

  def mark_processed!(memories = [])
    update!(processing_status: "processed", extracted_memories: memories)
  end

  def mark_failed!(error = nil)
    update!(processing_status: "failed")
  end

  # Returns all TO + CC addresses excluding garryslist and the sender.
  # Used for Reply All CC defaults and contact discovery.
  def other_recipients
    garryslist = ->(a) { a.to_s.include?("garryslist") }
    sender = from_email&.strip&.downcase

    all = (to_addresses || []).reject(&garryslist) +
          (cc_addresses || []).reject(&garryslist)
    all.reject! { |a| a.strip.downcase == sender } if sender
    all.uniq { |a| a.strip.downcase }
  end

  private

  def inherit_conversation_id
    self.conversation_id ||= user_email&.conversation_id
  end

  # Cold inbound emails have no parent user_email, so self-assign like UserEmail does
  def ensure_conversation_id
    update_column(:conversation_id, id) if conversation_id.nil?
  end
end
