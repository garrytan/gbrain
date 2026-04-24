class UserEmail < ApplicationRecord
  # == Data Documentation ==
  # Individual email sent to a user. Covers digests, welcome emails, outreach responses,
  # event invitations, and reminders. LLM-generated content with admin review workflow.
  # email_type determines which associations are required (conditional validations).
  #
  # == Status Lifecycle ==
  # pending → generating → generated → approved → sending → sent
  #                      ↘ failed                           ↘ bounced
  # Also: skipped (user opted out), cancelled (admin cancelled)
  #
  # == Key Columns ==
  # user_id: FK → User. The recipient.
  # email_type: String. Determines behavior and required associations.
  #   Values: digest, welcome, response, outreach, reminder,
  #   event_invitation, event_initial_invite, event_follow_up,
  #   event_you_should_meet, event_save_the_date.
  # status: String. See lifecycle above. Values: pending, generating, generated,
  #   approved, sending, sent, skipped, failed, bounced, cancelled.
  # digest_run_id: FK → DigestRun. REQUIRED when email_type == "digest".
  # event_email_run_id: legacy FK → event_email_runs (table soon-to-be dropped).
  #   Always NULL post-EventEmailRun → GenericEmailRun consolidation.
  # generic_email_run_id: FK → GenericEmailRun. REQUIRED when email_type == "generic"
  #   or email_type in EVENT_EMAIL_TYPES (legacy event-typed user_emails are repointed
  #   to a migrated GenericEmailRun).
  # event_invitation_id: FK → EventInvitation, nullable.
  # conversation_id: FK → ChatConversation, nullable. For outreach/response threading.
  # in_response_to_reply_id: FK → UserReply, nullable. The reply this email responds to.
  # reminder_for_email_id: FK → UserEmail (self-ref), nullable. The email this reminds about.
  # edited_by_id: FK → User (non-standard). Admin who last edited.
  # generated_subject: String. LLM-generated subject line.
  # generated_body: Text. LLM-generated email body.
  # final_subject: String. Subject after admin edits (or copy of generated).
  # final_body: Text. Body after admin edits (or copy of generated).
  # diff: Text. Diff between generated and final (tracks admin edits).
  # user_context: JSONB. User profile data snapshot at generation time
  #   {name, membership_status, expertise_level, ...}.
  # post_data: JSONB. Post/article data included in the email.
  # personal_references: JSONB. Personalization data used by LLM.
  # metadata: JSONB. Additional email metadata {delivery_id, ...}.
  # blocks: JSONB Array, nullable. Per-recipient frozen block snapshot
  #   populated at approval time by EmailRunApprovalService for
  #   GenericEmailRun emails. Mailer reads this (not run.blocks) when
  #   present. Contains the resolved AI body (as a text block), static
  #   CTAs, and greeting/unsubscribe system blocks. dynamic_url CTAs
  #   (e.g. RSVP) stay unresolved here — DynamicUrlResolver fills them
  #   at send time so tokens are fresh. NULL for non-approved rows and
  #   non-GenericEmailRun email types.
  # final_to: JSONB Array of recipient email addresses.
  # final_cc: JSONB Array of CC addresses.
  # final_bcc: JSONB Array of BCC addresses.
  # membership_status: String. Snapshot of user's membership status at send time.
  # llm_prompt: Text. Full prompt sent to LLM (debugging).
  # llm_response: Text. Raw LLM response (debugging).
  # llm_model: String. Which LLM model was used.
  # input_tokens: Integer. Token count for LLM input.
  # output_tokens: Integer. Token count for LLM output.
  # llm_duration_ms: Integer. LLM call duration in milliseconds.
  # error_message: String. Error details if status == "failed".
  # previous_error_message: Text, nullable. Preserved error from before retry_failed! cleared it.
  # failed_stage: String, nullable. Which stage failed: "generation" (no content produced)
  #   or "sending" (content exists but delivery failed). NULL for legacy rows.
  #   Used to scope retry: only "sending" failures are retryable via Resend.
  # outreach_step: String, nullable. Current step in outreach conversation.
  # reply_token: String. Unique token for tracking replies.
  # retry_count: Integer. Number of send retries.
  # sent_message_id: String. Resend API message ID after successful send.
  # generated_at: Timestamp. When LLM generation completed.
  # approved_at: Timestamp. When admin approved.
  # sent_at: Timestamp. When email was sent.
  #
  # == Quirks ==
  # - email_type determines REQUIRED associations: "digest" requires digest_run_id,
  #   EVENT_EMAIL_TYPES require event_email_run_id (conditional validations)
  # - final_to/final_cc/final_bcc are JSONB Arrays, not strings
  # - membership_status is a SNAPSHOT at send time, not a live lookup
  # - user_context is a SNAPSHOT of user profile data at generation time
  #
  # == Non-Standard FKs ==
  # edited_by_id → User (the admin who last edited this email)
  # reminder_for_email_id → UserEmail (self-ref, the email this is a reminder for)

  self.table_name = "user_emails"

  STATUSES = %w[pending generating generated approved sending sent skipped failed bounced cancelled].freeze
  EMAIL_TYPES = %w[digest welcome response outreach reminder event_invitation event_initial_invite event_follow_up event_you_should_meet event_save_the_date event_waitlist_invite event_static_content generic].freeze
  EVENT_EMAIL_TYPES = %w[event_initial_invite event_follow_up event_you_should_meet event_save_the_date event_waitlist_invite event_static_content].freeze
  FAILED_STAGES = %w[generation sending].freeze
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
    "event_waitlist_invite" => "EventMailer_ai_event_email",
    "event_static_content" => "EventMailer_ai_event_email",
    "generic" => "GenericEmailMailer_ai_generic_email",
    "outreach" => "UserMailer_outreach",
    "reminder" => "UserMailer_response"
  }.freeze

  belongs_to :digest_run, optional: true
  belongs_to :generic_email_run, optional: true
  belongs_to :user, optional: true
  belongs_to :in_response_to_reply, class_name: "UserReply", optional: true
  belongs_to :edited_by, class_name: "User", optional: true
  belongs_to :sent_by, class_name: "User", optional: true
  belongs_to :reminder_for_email, class_name: "UserEmail", optional: true
  belongs_to :event_invitation, optional: true
  has_many :user_replies, dependent: :destroy
  has_many :digest_replies, class_name: "UserReply", foreign_key: :user_email_id

  validates :status, inclusion: { in: STATUSES }
  validates :email_type, inclusion: { in: EMAIL_TYPES }
  validates :failed_stage, inclusion: { in: FAILED_STAGES }, allow_nil: true
  validates :digest_run, presence: true, if: -> { email_type == "digest" }
  # Event-typed user_emails (legacy "event_<type>" strings) and "generic"
  # both live under generic_email_run after the EventEmailRun consolidation.
  validates :generic_email_run, presence: true, if: -> { email_type == "generic" || email_type.in?(EVENT_EMAIL_TYPES) }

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

  def mark_failed!(error, failed_stage: nil)
    update!(status: "failed", failed_stage: failed_stage, error_message: error.to_s.truncate(1000))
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

  # Replace {{signoff}} placeholder with an admin-appropriate sign-off.
  #
  # Format rules:
  #   Garry (first_name == "Garry") → "-Garry"                  (his native short style)
  #   Anyone else                   → "-{full name}\nGarryslist.org"
  #
  # Accepts a full name string (e.g., "Jamison Mercurio"). Callers that
  # previously passed first_name should switch to passing `admin.name`.
  def self.resolve_signoff_in(text, admin_name)
    name = admin_name.presence || "Garry"
    first = name.split.first
    signoff = (first == "Garry") ? "-Garry" : "-#{name}\nGarryslist.org"
    text.to_s.gsub(SIGNOFF_PLACEHOLDER, signoff)
  end

  # Replace {{signoff}} with the admin's sign-off. Returns a new string.
  def resolve_signoff(admin = nil)
    name = admin&.name || edited_by&.name || "Garry"
    self.class.resolve_signoff_in(body, name)
  end

  # Resolve {{signoff}} and persist to final_body.
  # Preserves generated_body as the raw LLM output for audit.
  def resolve_signoff!(admin)
    name = admin&.name || "Garry"
    resolved = self.class.resolve_signoff_in(final_body.presence || generated_body, name)
    update!(final_body: resolved) if resolved != final_body
  end

  # Returns the Resend mailer_class tag this UserEmail was actually sent
  # under. Post-EventEmailRun consolidation, ALL event-typed sends go
  # through GenericEmailMailer — so user_emails attached to a generic_email_run
  # use the generic tag regardless of their (preserved-for-audit) email_type
  # string. Pre-consolidation user_emails (event_email_run_id NOT NULL,
  # generic_email_run_id NULL) keep the legacy EventMailer_* tag so historical
  # click attribution still matches the EmailEvent rows created at send time.
  def derived_mailer_class
    return MAILER_CLASS_MAP["generic"] if generic_email_run_id.present? && email_type.start_with?("event_")
    MAILER_CLASS_MAP[email_type]
  end

  # Which unsubscribe category does this email belong to?
  # Drives the UnsubscribesController's per-toggle flag lookup.
  # Generic emails route to :events when a run.event_id is set (the generic
  # email is "about an event"), otherwise :all_others.
  # Unknown email types default to :all_others so a future new type never
  # crashes unsubscribe flows.
  def unsubscribe_category
    case email_type
    when "digest"
      :digests
    when *EVENT_EMAIL_TYPES, "event_invitation"
      :events
    when "generic"
      generic_email_run&.event_id.present? ? :events : :all_others
    when "comment"
      :all_others
    else
      :all_others
    end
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
