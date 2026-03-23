class UserEmail < ApplicationRecord
  self.table_name = "user_emails"

  STATUSES = %w[pending generating generated approved sending sent skipped failed bounced cancelled].freeze
  EMAIL_TYPES = %w[digest welcome response outreach reminder event_invitation event_initial_invite event_follow_up event_you_should_meet event_save_the_date].freeze
  EVENT_EMAIL_TYPES = %w[event_initial_invite event_follow_up event_you_should_meet event_save_the_date].freeze
  SIGNOFF_PLACEHOLDER = "{{signoff}}"

  # Maps email_type → mailer_class tag (must match ApplicationMailer#tag_for_resend output).
  # Used by RecordLinkClickJob bridge to create EmailEvent records from gli.st clicks.
  MAILER_CLASS_MAP = {
    "digest" => "DigestMailer_digest",
    "welcome" => "UserMailer_welcome",
    "response" => "UserMailer_response",
    "event_invitation" => "EventMailer_drip",
    "event_initial_invite" => "EventMailer_ai_event_email",
    "event_follow_up" => "EventMailer_ai_event_email",
    "event_you_should_meet" => "EventMailer_ai_ysm_email",
    "event_save_the_date" => "EventMailer_ai_event_email",
    "outreach" => "UserMailer_outreach",
    "reminder" => "UserMailer_response"
  }.freeze

  belongs_to :digest_run, optional: true
  belongs_to :event_email_run, optional: true
  belongs_to :user, optional: true
  belongs_to :in_response_to_reply, class_name: "UserReply", optional: true
  belongs_to :edited_by, class_name: "User", optional: true
  belongs_to :reminder_for_email, class_name: "UserEmail", optional: true
  belongs_to :event_invitation, optional: true
  has_many :user_replies, dependent: :destroy
  has_many :digest_replies, class_name: "UserReply", foreign_key: :user_email_id

  validates :status, inclusion: { in: STATUSES }
  validates :email_type, inclusion: { in: EMAIL_TYPES }
  validates :digest_run, presence: true, if: -> { email_type == "digest" }
  validates :event_email_run, presence: true, if: -> { email_type.in?(EVENT_EMAIL_TYPES) }

  scope :by_status, ->(status) { where(status: status) }
  scope :approved, -> { where(status: "approved") }
  scope :pending_review, -> { where(status: "generated") }
  scope :digests, -> { where(email_type: "digest") }
  scope :welcomes, -> { where(email_type: "welcome") }
  scope :responses, -> { where(email_type: "response") }
  scope :outreach, -> { where(email_type: "outreach") }
  scope :reminders, -> { where(email_type: "reminder") }
  scope :responses_and_reminders, -> { where(email_type: %w[response reminder]) }
  scope :event_invitations, -> { where(email_type: "event_invitation") }
  scope :event_ai_emails, -> { where(email_type: EVENT_EMAIL_TYPES) }

  before_create :generate_reply_token
  after_create :set_conversation_id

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

  def mark_sending!
    update!(status: "sending")
  end

  def mark_sent!
    update!(status: "sent", sent_at: Time.current)
  end

  def mark_skipped!
    update!(status: "skipped")
  end

  def mark_bounced!(reason = "Recipient address bounced")
    update!(status: "bounced", error_message: reason)
  end

  def mark_failed!(error)
    update!(status: "failed", error_message: error.to_s.truncate(1000))
  end

  # Reset edits back to generated text
  def reset_to_generated!
    update!(final_subject: nil, final_body: nil, diff: nil)
  end

  # Cost estimate for this email based on token counts and model
  def estimated_cost
    return nil unless input_tokens && output_tokens

    input_rate, output_rate = case llm_model
    when /haiku/
      [0.25, 1.25]  # $/MTok
    when /sonnet/
      [3.0, 15.0]
    when /opus/
      [15.0, 75.0]
    else
      [3.0, 15.0]  # Default to Sonnet pricing
    end

    (input_tokens * input_rate / 1_000_000.0) + (output_tokens * output_rate / 1_000_000.0)
  end

  # Reply-to address for this email.
  # Uses random token when available (new emails), falls back to sequential ID
  # for backward compat (old emails created before token migration).
  def reply_to_address
    if reply_token.present?
      "email-#{reply_token}@#{AppConstants.reply_domain}"
    else
      "email-#{id}@#{AppConstants.reply_domain}"
    end
  end

  # Get all messages in this conversation thread (emails + replies), sorted by time
  def conversation_thread
    root_id = conversation_id || id
    emails = UserEmail.where(conversation_id: root_id).order(:created_at)
    replies = UserReply.where(conversation_id: root_id).includes(:email_attachments).order(:created_at)
    (emails + replies).sort_by(&:created_at)
  end

  # Replace {{signoff}} placeholder in arbitrary text.
  # Single place for the gsub logic — used by controller, mailer, and instance methods.
  def self.resolve_signoff_in(text, admin_name)
    name = admin_name.presence || "Garry"
    text.to_s.gsub(SIGNOFF_PLACEHOLDER, "-#{name}")
  end

  # Replace {{signoff}} with the admin's first name. Returns a new string.
  def resolve_signoff(admin = nil)
    name = admin&.first_name || edited_by&.first_name || "Garry"
    self.class.resolve_signoff_in(body, name)
  end

  # Resolve {{signoff}} and persist to final_body.
  # Preserves generated_body as the raw LLM output for audit.
  def resolve_signoff!(admin)
    name = admin&.first_name || "Garry"
    resolved = self.class.resolve_signoff_in(final_body.presence || generated_body, name)
    update!(final_body: resolved) if resolved != final_body
  end

  def derived_mailer_class
    MAILER_CLASS_MAP[email_type]
  end

  private

  # Generate a random 10-char alphanumeric token for non-enumerable reply-to addresses.
  # Retries on uniqueness collision (extremely unlikely with 36^10 ≈ 3.6 quintillion combos).
  def generate_reply_token
    return if reply_token.present?

    loop do
      self.reply_token = SecureRandom.alphanumeric(10).downcase
      break unless UserEmail.where(reply_token: reply_token).exists?
    end
  end

  def set_conversation_id
    update_column(:conversation_id, id) if conversation_id.nil?
  end
end
