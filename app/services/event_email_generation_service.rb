class EventEmailGenerationService
  include VerboseLogging

  # Generate a batch of AI event emails.
  # Creates an EventEmailRun, finds eligible users, bulk-inserts UserEmail records,
  # and fans out EventEmailGenerationJob per email.
  def generate!(event, email_type:, special_instructions: nil, triggered_by: "manual", limit: nil)
    log "[EventEmailGenerationService].generate! - event=#{event.name} type=#{email_type} limit=#{limit || 'none'}"

    raise "This event has already occurred. Emails cannot be generated for past events." if event.event_date.present? && event.event_date < Time.current

    users = eligible_users(event, email_type)
    users = users.first(limit.to_i) if limit.present? && limit.to_i > 0
    log "[EventEmailGenerationService].generate! - #{users.size} eligible users"

    if users.empty?
      if event.event_invitations.none?
        raise "No users have been invited to this event yet. Invite users first, then generate emails."
      else
        raise "No eligible users for #{email_type.titleize}. All invited users have already received this email type."
      end
    end

    run = EventEmailRun.create!(
      event: event,
      email_type: email_type,
      status: "generating",
      special_instructions: special_instructions,
      triggered_by: triggered_by,
      total_count: users.size,
      generation_started_at: Time.current
    )

    # Bulk insert UserEmail records with dual FK (event_email_run + event_invitation)
    invitations_by_user_id = event.event_invitations.index_by(&:user_id)
    attrs = users.map do |user|
      invitation = invitations_by_user_id[user.id]
      {
        event_email_run_id: run.id,
        event_invitation_id: invitation&.id,
        user_id: user.id,
        email_type: "event_#{email_type}",
        status: "pending",
        membership_status: user.membership&.status || "none",
        user_context: {},
        post_data: {},
        created_at: Time.current,
        updated_at: Time.current
      }
    end
    UserEmail.insert_all(attrs)

    # Fan out generation jobs
    run.user_emails.where(status: "pending").find_each do |email|
      EventEmailGenerationJob.perform_later(email.id)
    end

    log "[EventEmailGenerationService].generate! - queued #{run.total_count} generation jobs"
    run
  end

  private

  def eligible_users(event, email_type)
    case email_type
    when "initial_invite"
      # Invited users who haven't been sent an initial invite yet (across all runs)
      # Only actually-sent emails block re-generation; unsent emails (generated, failed, etc.) do not
      already_sent_user_ids = UserEmail
        .where(email_type: "event_initial_invite")
        .joins(:event_email_run)
        .where(event_email_runs: { event_id: event.id })
        .where(status: "sent")
        .distinct
        .pluck(:user_id)

      event.event_invitations
        .includes(:user)
        .where.not(user_id: already_sent_user_ids)
        .map(&:user)
        .compact

    when "follow_up"
      # Invited users still awaiting reply
      event.event_invitations
        .awaiting_reply
        .includes(:user)
        .map(&:user)
        .compact

    when "you_should_meet"
      # Confirmed attendees who haven't been sent a YSM email yet (across all runs)
      # Only actually-sent emails block re-generation; unsent emails (generated, failed, etc.) do not
      already_sent_user_ids = UserEmail
        .where(email_type: "event_you_should_meet")
        .joins(:event_email_run)
        .where(event_email_runs: { event_id: event.id })
        .where(status: "sent")
        .distinct
        .pluck(:user_id)

      event.event_invitations
        .confirmed
        .includes(:user)
        .where.not(user_id: already_sent_user_ids)
        .map(&:user)
        .compact
    else
      []
    end
  end
end
