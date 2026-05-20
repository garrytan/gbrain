# Generation driver for GenericEmailRun. Resolves recipients via
# EmailRunRecipientResolver, creates one pending UserEmail per recipient
# with email_type "generic" and generic_email_run_id set, flips the run
# to `generating`, and fans out per-recipient GenericEmailGenerationJobs.
#
# Every recipient of an AI-block run goes through the LLM — there's no
# opt-out branch. Thin profiles still get a personalized paragraph; the
# prompt has enough event context to produce something reasonable even
# when the user's profile is sparse. (The old use_static opt-out branch
# was removed in v1.31.5.2 — admins couldn't see or control it, and
# output was inconsistent across recipients within the same run.)
#
# Raises EmptyAudienceError when the resolver returns zero recipients, and
# InvalidStateError when the run is not in a state that can be (re)generated.
class EmailRunGenerationService
  include VerboseLogging

  class Error < StandardError; end
  class EmptyAudienceError < Error; end
  class InvalidStateError < Error; end
  class EventNotReadyError < Error; end

  # Invite-style emails require the event have a confirmed time + venue
  # before they can go out. Waitlist + save-the-date are exempt — those
  # are pre-logistics hype.
  EVENT_READINESS_REQUIRED_TYPES = %w[initial_invite follow_up you_should_meet].freeze

  # Recipient fan-out is enqueued in batches via ActiveJob.perform_all_later
  # so a 5k-recipient run is a handful of bulk inserts into solid_queue_jobs
  # instead of 5,000 sequential perform_later round-trips (the latter is what
  # made the synchronous request freeze for 30s+ — see EmailRunGenerationJob).
  ENQUEUE_BATCH_SIZE = 1_000

  def initialize(runnable)
    @runnable = runnable
  end

  # Synchronous, cheap, request-safe. Validates the run can generate and
  # atomically claims it (status -> generating). Does NOT resolve the full
  # recipient set or insert any rows — that's fan_out!'s job (run async by
  # EmailRunGenerationJob so the controller can redirect immediately).
  #
  # Raises EventNotReadyError / Error / InvalidStateError / EmptyAudienceError
  # so the controller can surface a builder flash before anything is enqueued.
  def claim!
    check_event_readiness!

    # Pre-flight: a static run (no AI block) MUST have a static_subject set.
    # Otherwise every recipient would get marked failed one by one — fail
    # loudly before flipping status so the admin sees a single clear error.
    if @runnable.static_run? && @runnable.static_subject.to_s.strip.empty?
      raise Error, "This run has no AI block. Set the Subject field on the builder before generating."
    end

    # Atomic status flip — guarantees only one claim! wins when two requests
    # race. The WHERE clause ensures concurrent callers that saw a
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

    # Cheap empty-audience guard: EXISTS (LIMIT 1), not a full materialization.
    # Surfacing this synchronously keeps the existing builder-flash UX —
    # the expensive .to_a + insert happens later in fan_out!.
    unless any_recipients?
      # Revert the status flip so the admin can fix the audience and retry.
      @runnable.update_column(:status, "pending")
      raise EmptyAudienceError, empty_audience_message
    end

    @runnable
  end

  # Expensive: resolve the full recipient set, insert one pending UserEmail
  # per recipient, and fan out per-recipient generation jobs in bulk. Meant
  # to run inside EmailRunGenerationJob, off the request thread.
  #
  # Idempotent: only proceeds when the run is still `generating` (the state
  # claim! left it in). A retried/re-run job that finds another state — or a
  # completed fan-out — no-ops.
  #
  # Re-entry while still `generating` (SolidQueue retry: deploy SIGTERM
  # mid-perform, watchdog release) re-runs delete_all + re-insert. This is
  # safe by ordering: recipients are inserted with NO content and the
  # per-recipient LLM jobs run strictly AFTER this method, so a retry only
  # redoes cheap DB work and stale enqueued jobs no-op on deleted ids — the
  # run still converges to fully generated. A `fanned_out_at` one-shot marker
  # is the hardening if this window ever proves costly (separate PR — needs a
  # column).
  def fan_out!
    return @runnable unless @runnable.status == "generating"

    users = EmailRunRecipientResolver.new(@runnable).users
    users = users.to_a if users.respond_to?(:to_a)

    if users.empty?
      # Race: the audience emptied between claim! and the job running. Revert
      # so the admin can fix the filter and retry, mirroring claim!.
      @runnable.update_column(:status, "pending")
      log "[EmailRunGenerationService] #{@runnable.class.name}##{@runnable.id} aborted fan-out: audience empty"
      return @runnable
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

    enqueue_generation_jobs
    # Push the now-known total_count to any admin already on the reviewer page.
    @runnable.broadcast_header_refresh if @runnable.respond_to?(:broadcast_header_refresh)
    log "[EmailRunGenerationService] #{@runnable.class.name}##{@runnable.id} queued #{@runnable.total_count} jobs"
    @runnable
  end

  # Synchronous combined path. Kept for callers/tests that want the whole
  # thing inline; the controller uses claim! + EmailRunGenerationJob instead.
  def generate!
    claim!
    fan_out!
  end

  private

  # Resolve the audience scope but check existence cheaply (LIMIT 1) rather
  # than pulling every row into memory. Some resolver branches return an
  # Array (not a relation) — fall back to .any? there.
  def any_recipients?
    scope = EmailRunRecipientResolver.new(@runnable).users
    scope.respond_to?(:exists?) ? scope.exists? : Array(scope).any?
  end

  # Bulk-enqueue in batches. ActiveJob.perform_all_later -> SolidQueue
  # enqueue_all does a single multi-row insert per batch instead of one
  # INSERT per recipient.
  def enqueue_generation_jobs
    job_class = generation_job_class
    @runnable.user_emails.where(status: "pending").pluck(:id).each_slice(ENQUEUE_BATCH_SIZE) do |email_ids|
      ActiveJob.perform_all_later(email_ids.map { |email_id| job_class.new(email_id) })
    end
  end

  def build_attrs(users)
    now = Time.current
    reply_tokens = unique_reply_tokens(users.size)
    users.each_with_index.map do |user, idx|
      base = {
        user_id: user.id,
        email_type: user_email_type,
        status: "pending",
        membership_status: user.membership&.status || "none",
        user_context: {},
        post_data: {},
        reply_token: reply_tokens[idx],
        created_at: now,
        updated_at: now
      }
      base.merge(runnable_fk(user))
    end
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
