# Polymorphic generation driver for EmailBlockable runnables.
#
# Resolves recipients via EmailRunRecipientResolver, creates one pending
# UserEmail per recipient with the right FK (event_email_run_id or
# generic_email_run_id), flips the run to `generating`, and fans out
# per-recipient generation jobs.
#
# - EventEmailRun: creates UserEmails of type "event_<email_type>" and
#   enqueues EventEmailGenerationJob (same shape as the legacy
#   EventEmailGenerationService path).
# - GenericEmailRun: creates UserEmails of type "generic" and enqueues
#   GenericEmailGenerationJob.
#
# Raises EmptyAudienceError when the resolver returns zero recipients, and
# InvalidStateError when the run is not in a state that can be (re)generated.
class EmailRunGenerationService
  include VerboseLogging

  class Error < StandardError; end
  class EmptyAudienceError < Error; end
  class InvalidStateError < Error; end

  def initialize(runnable)
    @runnable = runnable
  end

  def generate!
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
      raise EmptyAudienceError, "No eligible recipients."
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
        user_context: {},
        post_data: {},
        reply_token: reply_tokens[idx],
        created_at: now,
        updated_at: now
      }
      base.merge(runnable_fk(user))
    end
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

  def runnable_fk(user)
    case @runnable
    when EventEmailRun
      invitation = @runnable.event.event_invitations.find_by(user_id: user.id)
      { event_email_run_id: @runnable.id, event_invitation_id: invitation&.id }
    when GenericEmailRun
      { generic_email_run_id: @runnable.id }
    end
  end

  def user_email_type
    case @runnable
    when EventEmailRun then "event_#{@runnable.email_type}"
    when GenericEmailRun then "generic"
    end
  end

  def generation_job_class
    case @runnable
    when EventEmailRun then EventEmailGenerationJob
    when GenericEmailRun then GenericEmailGenerationJob
    else raise ArgumentError, "unknown runnable: #{@runnable.class}"
    end
  end
end
