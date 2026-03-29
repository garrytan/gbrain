class Membership < ApplicationRecord
  # == Data Documentation ==
  # Membership lifecycle. One per user. Status drives User#verified? delegation.
  # Application includes 4 essay questions (grew_up, civic_anger_story, most_broken,
  # influential_leader). Admins approve/reject. Stripe payment activates.
  #
  # == Status Lifecycle ==
  # draft → applied (user submits application)
  # applied → approved (admin approves) | rejected | draft (edit) | archived | blocked
  # approved → active (Stripe payment completes) | applied (admin reverts) | blocked
  # active → expired (Stripe lapses) | blocked
  # rejected → applied (user re-applies) | blocked
  # expired → active (user re-pays) | blocked
  # archived → applied (user re-applies) | blocked
  # blocked → restored to status_before_block on unblock (any status)
  #
  # == Key Columns ==
  # user_id: FK → User. One membership per user.
  # status: String (NOT enum). See lifecycle above. Enforced by ALLOWED_TRANSITIONS.
  # membership_type: String. "standard" | "lifetime". Default: "standard".
  # membership_version: Integer. 1=welcome email flow, 2=conversational onboarding. Immutable after creation.
  #   Set by FeatureFlag.enabled?(:conversational_onboarding) at creation time.
  # activation_source: String, nullable. How this membership was activated (e.g., "stripe", "admin", "import").
  #   Present = skip essay validation.
  # current_step: Integer, nullable. Multi-step application progress tracker.
  # location: String. Self-reported location during application.
  # grew_up: Text. Essay: "Where did you grow up?"
  # civic_anger_story: Text. Essay: "What makes you angry about your city?"
  # most_broken: Text. Essay: "What's the most broken thing?"
  # influential_leader: Text. Essay: "Most influential leader?"
  # civic_issues: Text. Free-text civic issues (legacy, see civic_issues_selected).
  # civic_engagement: Text. Free-text civic engagement (legacy, see civic_engagement_selected).
  # civic_issues_selected: JSONB Array of selected issue strings ["housing", "transit", ...].
  # civic_engagement_selected: JSONB Array of selected engagement strings ["volunteered", "donated", ...].
  # referral_source: String. How applicant heard about GL.
  # evaluation_data: JSONB {score: Float, reasoning: String, ...}. LLM application evaluation results.
  # extracted_profile_data: JSONB. TWO formats!
  #   Legacy: {"name": "John", "issues": ["housing"]}
  #   New: {"name": {"value": "John", "confidence": "high"}, ...}
  #   Always use safe_extracted_profile_data to handle both formats.
  # shared_personal_example: Boolean (default: false). Whether applicant shared a personal civic story.
  # approved_by_id: FK → User (non-standard). The admin who approved this application.
  # applied_at: Timestamp. When application was submitted.
  # approved_at: Timestamp. When admin approved.
  # activated_at: Timestamp. When Stripe payment completed.
  # rejected_at: Timestamp. When admin rejected.
  # expires_at: Timestamp. When membership expires (Stripe subscription end).
  # skipped_at: Timestamp. When applicant skipped a step.
  # outreach_step: String, nullable. Current step in outreach conversation flow.
  # outreach_conversation_id: FK → ChatConversation, nullable. The outreach chat thread.
  # ping_sent_at: Timestamp. When last outreach ping was sent.
  # last_activity_at: Timestamp. Most recent activity by this member.
  # status_before_block: String, nullable. Stores the membership status before blocking
  #   so unblock can restore it. Set by block!, cleared by restore_from_block!.
  #
  # == Quirks ==
  # - User.verified? delegates to membership.active? — no boolean on users
  # - Status transitions are one-way, enforced by status_cannot_regress callback
  # - membership_version is set at creation, cannot change mid-stream
  # - Essay validations (80 char min) are CONDITIONAL: skip if draft?, activation_source present, or conversational_onboarding?
  # - extracted_profile_data has TWO formats — always use safe_extracted_profile_data
  # - blocked can be restored via restore_from_block! (uses status_before_block)
  #
  # == Non-Standard FKs ==
  # approved_by_id → User (the admin who approved this application)

  belongs_to :user
  belongs_to :approved_by, class_name: "User", optional: true

  STATUSES = %w[draft applied approved active expired rejected archived blocked].freeze
  TYPES = %w[standard lifetime].freeze

  # Membership version determines the onboarding/review flow:
  #   v1 (default): welcome email flow — admin generates a welcome email, reviews in markdown editor
  #   v2: conversational outreach — AI-driven back-and-forth with the applicant,
  #       chat-based review UI with inline actions, score sparkline, and simulate reply
  # Set at creation time based on the conversational_onboarding feature flag.
  VERSION_WELCOME_EMAIL = 1
  VERSION_CONVERSATIONAL = 2

  EXAMPLE_ANSWERS = {
    "grew_up" => "I grew up in Fremont, the child of working class Chinese American immigrants. They struggled and I wanted to give my parents and brother a home. I learned to make web pages, got a job, and helped my parents buy the home they live in now. It taught me tech is something that can create prosperity, and now I live in San Francisco, the city where I learned to code and started my first startup. I want prosperity for everyone.",
    "civic_anger_story" => "When Asian elders like Vicha Ratanapakdee were shoved, robbed, even killed on our streets, and DA Chesa Boudin's approach left our communities feeling unprotected, I was furious for our grandparents and our kids. At the same time, San Francisco removed algebra from middle schools, shutting our children out of opportunities in a city built on math and engineering. That's why we rolled up our sleeves and helped recall both the DA and school board — because our elders deserve safety and our children deserve a real education.",
    "most_broken" => "San Francisco makes it nearly impossible to build new housing. A single permit can take years and cost hundreds of thousands of dollars before you even break ground. Meanwhile rents keep climbing and young people and families keep leaving. The permitting system is broken and the people who benefit from scarcity have no incentive to fix it.",
    "influential_leader" => "San Jose Mayor Matt Mahan, now running for Governor of California, reshaped how I think about leadership because he actually cut homelessness by about 23%, built over 1,000 shelter beds, and is willing to stand up to special interests instead of just talking big. He's the rare YIMBY who also believes in public safety, shelter, and recovery — proof you can demand more housing and still insist on clean, safe, functional cities."
  }.freeze

  validates :status, inclusion: { in: STATUSES }
  validates :membership_type, inclusion: { in: TYPES }
  # Essay validations only apply to user-submitted applications (draft → applied).
  # Admin-granted memberships (activation_source present) skip these.
  validates :grew_up, :civic_anger_story, :most_broken, :influential_leader,
            length: { minimum: 80, message: "must be at least 80 characters" }, unless: :skip_essay_validation?
  validates :location, :civic_issues, :grew_up, :civic_anger_story,
            :most_broken, :influential_leader, presence: true, unless: :skip_essay_validation?
  validate :status_cannot_regress, if: :status_changed?

  scope :draft, -> { where(status: "draft") }
  scope :applied, -> { where(status: "applied") }
  scope :approved, -> { where(status: "approved") }
  scope :active, -> { where(status: "active") }
  scope :rejected, -> { where(status: "rejected") }
  scope :expired, -> { where(status: "expired") }
  scope :archived, -> { where(status: "archived") }
  scope :blocked, -> { where(status: "blocked") }
  scope :lifetime, -> { where(membership_type: "lifetime") }

  def draft?() = status == "draft"
  def active?() = status == "active"
  def lifetime?() = membership_type == "lifetime"
  def approved?() = status == "approved"
  def applied?() = status == "applied"
  def rejected?() = status == "rejected"
  def expired?() = status == "expired"
  def archived?() = status == "archived"
  def blocked?() = status == "blocked"

  def approve!(approved_by: nil)
    update!(status: "approved", approved_at: Time.current, approved_by: approved_by)
  end

  def reject!
    update!(status: "rejected", rejected_at: Time.current)
  end

  def submit_as_admin!
    update!(
      status: "applied",
      activation_source: "admin_accepted",
      applied_at: Time.current
    )
  end

  def archive!
    update!(status: "archived", last_activity_at: Time.current)
  end

  def unarchive!
    update!(status: "applied", last_activity_at: Time.current)
  end

  def block!
    transaction do
      # Cancel any pending outreach emails before blocking (keep records for audit trail)
      user.user_emails.where(email_type: "outreach", status: %w[generating generated approved])
        .update_all(status: "cancelled")
      self.status_before_block = status unless status == "blocked"
      update!(status: "blocked", last_activity_at: Time.current)
    end
  end

  def restore_from_block!
    restore_to = status_before_block || "applied"
    update!(status: restore_to, status_before_block: nil, last_activity_at: Time.current)
  end

  def unreject!
    update!(status: "applied", rejected_at: nil)
  end

  def unapprove!
    update!(status: "applied", approved_at: nil)
  end

  def edit_application!
    update!(status: "draft", applied_at: nil, evaluation_data: {})
  end

  def activate!(source:)
    update!(
      status: "active",
      activation_source: source,
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
  end

  def grant_lifetime!
    update!(
      status: "active",
      membership_type: "lifetime",
      activation_source: "admin",
      activated_at: Time.current,
      approved_at: approved_at || Time.current,
      expires_at: nil
    )
  end

  # Dynamic outreach steps: step_1, step_2, step_3, ... step_N
  # Special steps: accept, reject, reply (not stored on membership.outreach_step)
  VALID_STEP_PATTERN = /\Astep_\d+\z/.freeze
  SPECIAL_STEPS = %w[accept reject reply].freeze

  def self.valid_outreach_step?(step)
    SPECIAL_STEPS.include?(step.to_s) || VALID_STEP_PATTERN.match?(step.to_s)
  end

  # Shared thread loading for OutreachEmailGenerator + ConversationIntelligenceExtractor.
  # Returns array of hashes: [{ type: :outbound/:inbound, at:, body:, subject:, step: }, ...]
  def conversation_thread
    return [] unless outreach_conversation_id

    emails = user.user_emails.where(conversation_id: outreach_conversation_id)
      .where(status: %w[approved sent])
    replies = UserReply.where(conversation_id: outreach_conversation_id).order(:created_at)

    # Sort outbound by step sequence (step_1=1, step_2=2, ...),
    # then interleave replies between steps using sent_at boundaries.
    # This respects conversation threading even when drafts are pre-generated.
    sorted_outbound = emails.sort_by { |e| e.outreach_step.to_s[/\d+/].to_i }

    thread = []

    # Include any replies that arrived before the first outbound was sent
    if sorted_outbound.any?
      first_sent = sorted_outbound.first.sent_at || sorted_outbound.first.approved_at || sorted_outbound.first.created_at
      replies.select { |r| r.created_at < first_sent }.each { |r|
        thread << { type: :inbound, at: r.created_at, body: r.extracted_body || r.raw_body }
      }
    else
      # No outbound emails — return all replies chronologically
      return replies.map { |r| { type: :inbound, at: r.created_at, body: r.extracted_body || r.raw_body } }
    end

    sorted_outbound.each_with_index do |email, idx|
      email_sent = email.sent_at || email.approved_at || email.created_at
      next_email = sorted_outbound[idx + 1]
      next_sent = next_email ? (next_email.sent_at || next_email.approved_at || next_email.created_at) : nil

      thread << { type: :outbound, at: email_sent, subject: email.subject,
          body: email.final_body || email.generated_body || email.body, step: email.outreach_step }

      # Replies received after this email was sent, before the next was sent
      replies.select { |r|
        r.created_at >= email_sent && (next_sent.nil? || r.created_at < next_sent)
      }.each { |r|
        thread << { type: :inbound, at: r.created_at, body: r.extracted_body || r.raw_body }
      }
    end

    thread
  end

  # Type-safe accessor — returns Hash with dereferenced values.
  # Rich format entries ({"value" => "x", "confidence" => "medium"}) → flat strings.
  # Legacy flat strings pass through unchanged. Consumers get clean values.
  def safe_extracted_profile_data
    epd = extracted_profile_data
    return {} unless epd.is_a?(Hash)
    epd.transform_values { |v| v.is_a?(Hash) ? v["value"] : v }
  end

  def skip_essay_validation?
    draft? || activation_source.present? || conversational_onboarding?
  end

  def conversational_onboarding?
    membership_version == VERSION_CONVERSATIONAL
  end

  def v2?
    membership_version == VERSION_CONVERSATIONAL
  end

  # Determine the version for a new membership based on the current feature flag
  def self.current_version
    FeatureFlag.enabled?(:conversational_onboarding) ? VERSION_CONVERSATIONAL : VERSION_WELCOME_EMAIL
  end

  after_commit :check_auto_event_invites, if: -> { saved_change_to_status? && (active? || approved?) }
  after_commit :auto_generate_first_outreach, if: -> { saved_change_to_status? && applied? && v2? && activation_source != "admin_accepted" }

  private

  def check_auto_event_invites
    EventAutoInviteJob.perform_later(user_id)
  end

  # v2 conversational onboarding: auto-generate step_1 outreach email
  # AND welcome/decision email when membership is submitted.
  # Admin still reviews and sends manually.
  def auto_generate_first_outreach
    return if outreach_conversation_id.present? # already started
    OutreachEmailGenerationJob.perform_later(user_id, step: "step_1")
    # Pre-generate the welcome/decision email so the Decision tab is ready immediately
    UserEmail.create!(user_id: user_id, email_type: "welcome", status: "generating")
    WelcomeEmailGenerationJob.perform_later(user_id)
  end

  # Valid forward transitions only — no going backward
  ALLOWED_TRANSITIONS = {
    "draft" => %w[applied],
    "applied" => %w[approved rejected draft archived blocked],
    "approved" => %w[active applied blocked],
    "active" => %w[expired blocked],
    "rejected" => %w[applied blocked],
    "expired" => %w[active blocked],
    "archived" => %w[applied blocked],
    "blocked" => %w[draft applied approved active expired archived]
  }.freeze

  def status_cannot_regress
    return if new_record?
    old_status = status_was
    return unless old_status

    allowed = ALLOWED_TRANSITIONS[old_status] || []
    unless allowed.include?(status)
      errors.add(:status, "cannot transition from #{old_status} to #{status}")
    end
  end
end
