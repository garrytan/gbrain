# Generation driver for GenericEmailRun. Resolves recipients via
# EmailRunRecipientResolver, creates one pending UserEmail per recipient
# with email_type "generic" and generic_email_run_id set, flips the run
# to `generating`, and fans out per-recipient GenericEmailGenerationJobs.
#
# For event-typed runs (save_the_date / you_should_meet / waitlist_invite)
# the resolver dispatches on email_type and applies use_static pre-tagging
# via static_user_context — same behavior the legacy EventEmailGenerationService
# had pre-consolidation.
#
# Raises EmptyAudienceError when the resolver returns zero recipients, and
# InvalidStateError when the run is not in a state that can be (re)generated.
class EmailRunGenerationService
  include VerboseLogging

  class Error < StandardError; end
  class EmptyAudienceError < Error; end
  class InvalidStateError < Error; end
  class EventNotReadyError < Error; end

  # Save-the-date personalization needs essay data — see static_user_context.
  ESSAY_FIELDS = %i[grew_up civic_anger_story most_broken influential_leader civic_issues].freeze

  # Invite-style emails require the event have a confirmed time + venue
  # before they can go out. Waitlist + save-the-date are exempt — those
  # are pre-logistics hype.
  EVENT_READINESS_REQUIRED_TYPES = %w[initial_invite follow_up you_should_meet].freeze

  def initialize(runnable)
    @runnable = runnable
  end

  def generate!
    check_event_readiness!

    # Atomic status flip — guarantees only one generate! wins when two
    # requests race. The WHERE clause ensures concurrent callers that saw a
    # generateable status both try to flip, but only one row gets updated.
    # The loser gets a zero return and raises InvalidStateError instead of
    # double-generating.
    updated = @runnable.class
      .where(id: @runnable.id, status: %w[pending ready_for_review failed])
      .update_all(
        status: "generating",
        generated_count: 0,
        approved_count: 0,
        skipped_count: 0,
        generation_started_at: Time.current
      )

    if updated.zero?
      @runnable.reload
      raise InvalidStateError, "cannot generate while status is #{@runnable.status}"
    end

    @runnable.reload

    users = EmailRunRecipientResolver.new(@runnable).users
    users = users.to_a if users.respond_to?(:to_a)

    if users.empty?
      # Revert the status flip so the admin can fix the audience and retry.
      @runnable.update_column(:status, "pending")
      raise EmptyAudienceError, empty_audience_message
    end

    ActiveRecord::Base.transaction do
      # For regenerate from ready_for_review/failed, clear prior rows so we
      # insert a fresh set. Historical audit of prior generations lives in
      # the run's status/count history; individual UserEmail rows are
      # considered ephemeral per-generation artifacts.
      @runnable.user_emails.delete_all if @runnable.user_emails.any?

      @runnable.update!(
        total_count: users.size,
        generated_count: 0,
        skipped_count: 0
      )

      UserEmail.insert_all(build_attrs(users))
      @runnable.user_emails.where(conversation_id: nil).update_all("conversation_id = id")
    end

    job_class = generation_job_class
    @runnable.user_emails.where(status: "pending").find_each do |email|
      job_class.perform_later(email.id)
    end

    log "[EmailRunGenerationService] #{@runnable.class.name}##{@runnable.id} queued #{@runnable.total_count} jobs"
    @runnable
  end

  private

  def build_attrs(users)
    now = Time.current
    reply_tokens = unique_reply_tokens(users.size)
    users.each_with_index.map do |user, idx|
      base = {
        user_id: user.id,
        email_type: user_email_type,
        status: "pending",
        membership_status: user.membership&.status || "none",
        user_context: static_user_context(user),
        post_data: {},
        reply_token: reply_tokens[idx],
        created_at: now,
        updated_at: now
      }
      base.merge(runnable_fk(user))
    end
  end

  # Pre-tag user_emails that should skip the LLM. Mirrors the legacy
  # EventEmailGenerationService logic: waitlist_invite is always static
  # (no LLM personalization), and save_the_date thin profiles (no
  # membership row OR draft membership without essays) skip the LLM
  # because there's nothing to personalize against.
  def static_user_context(user)
    return {} unless event_typed_run?

    return { "use_static" => true } if @runnable.email_type == "waitlist_invite"
    return {} unless @runnable.email_type == "save_the_date"

    membership = user.membership
    return { "use_static" => true } if membership.nil?
    return {} if membership.status.in?(%w[active approved applied])

    has_essays = ESSAY_FIELDS.any? { |f| membership.send(f).present? }
    has_essays ? {} : { "use_static" => true }
  end

  def event_typed_run?
    @runnable.is_a?(GenericEmailRun) &&
      @runnable.event &&
      @runnable.email_type.in?(GenericEmailRun::EVENT_TYPED_EMAIL_TYPES)
  end

  def check_event_readiness!
    # Fires for ANY event-attached generic run whose email_type is in
    # EVENT_READINESS_REQUIRED_TYPES — including initial_invite + follow_up,
    # which are NOT in EVENT_TYPED_EMAIL_TYPES. The legacy
    # EventEmailRunsController#create enforced this same gate; without it,
    # admins could send invite-style emails for events with no time/venue.
    return unless @runnable.is_a?(GenericEmailRun) && @runnable.event
    return unless EVENT_READINESS_REQUIRED_TYPES.include?(@runnable.email_type)

    event = @runnable.event
    return if event.ready_for_invite_emails?

    missing = []
    missing << "a confirmed time" unless event.has_confirmed_time?
    missing << "a confirmed venue address" unless event.has_confirmed_location?
    raise EventNotReadyError,
      "Cannot generate #{@runnable.email_type.titleize} emails without #{missing.join(' and ')}. Update the event details first."
  end

  # Type-specific empty-audience messages so admins know whether the
  # cohort is genuinely exhausted or the audience filter is wrong.
  EMPTY_AUDIENCE_MESSAGES = {
    "save_the_date"   => "No eligible users for Save the Date. All users may have already received this email.",
    "you_should_meet" => "No eligible users for You Should Meet. All confirmed attendees may have already received this email.",
    "waitlist_invite" => "No eligible users for Waitlist Invite. All eligible users may have already received this email."
  }.freeze

  def empty_audience_message
    return "No eligible recipients." unless event_typed_run?
    EMPTY_AUDIENCE_MESSAGES[@runnable.email_type] ||
      "No eligible users for #{@runnable.email_type.titleize}. All invited users have already received this email type."
  end

  # Batch-generate N unique reply tokens. Previous implementation did one DB
  # existence query per recipient, which was an N-query tax on every generate.
  # Instead, generate in memory, bulk-check against DB, and regenerate
  # colliders. Collision probability at 10 chars alphanumeric lowercase is
  # ~1 in 3.6 trillion so the regenerate path is almost never hit.
  def unique_reply_tokens(count)
    tokens = Array.new(count) { SecureRandom.alphanumeric(10).downcase }
    existing = UserEmail.where(reply_token: tokens).pluck(:reply_token).to_set
    tokens.map! do |t|
      next t unless existing.include?(t)
      loop do
        candidate = SecureRandom.alphanumeric(10).downcase
        break candidate unless existing.include?(candidate) || tokens.include?(candidate)
      end
    end
    tokens
  end

  def runnable_fk(_user)
    { generic_email_run_id: @runnable.id }
  end

  # Event-typed runs (save_the_date / you_should_meet / waitlist_invite)
  # tag user_emails with "event_<type>" to match the legacy MAILER_CLASS_MAP
  # keys, scopes (UserEmail::EVENT_EMAIL_TYPES), and SpamTestEmailRenderer
  # source lookups. Without this, post-consolidation analytics for event
  # types diverge from pre-consolidation history.
  def user_email_type
    if event_typed_run?
      "event_#{@runnable.email_type}"
    else
      "generic"
    end
  end

  def generation_job_class
    GenericEmailGenerationJob
  end
end
