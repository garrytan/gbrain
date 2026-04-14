class EventEmailGenerationService
  include VerboseLogging

  ESSAY_FIELDS = %i[grew_up civic_anger_story most_broken influential_leader civic_issues].freeze

  # Generate a batch of AI event emails.
  # Creates an EventEmailRun, finds eligible users, bulk-inserts UserEmail records,
  # and fans out EventEmailGenerationJob per email.
  def generate!(event, email_type:, audience: "all", special_instructions: nil, triggered_by: "manual", limit: nil, static_subject: nil, static_body: nil)
    log "[EventEmailGenerationService].generate! - event=#{event.name} type=#{email_type} audience=#{audience} limit=#{limit || 'none'}"

    cutoff = event.time_tbd ? event.event_date.end_of_day : event.event_date
    raise "This event has already occurred. Emails cannot be generated for past events." if event.event_date.present? && cutoff < Time.current

    if email_type == "static_content"
      raise "Static content requires a subject." if static_subject.blank?
      raise "Static content requires a body." if static_body.blank?
    end

    users = eligible_users(event, email_type, audience: audience)
    users = users.first(limit.to_i) if limit.present? && limit.to_i > 0
    log "[EventEmailGenerationService].generate! - #{users.size} eligible users"

    if users.empty?
      if email_type == "save_the_date"
        raise "No eligible users for Save the Date. All users may have already received this email."
      elsif email_type == "static_content"
        raise "No eligible users for Static Content. Adjust the audience or invite users first."
      elsif event.event_invitations.none?
        raise "No users have been invited to this event yet. Invite users first, then generate emails."
      else
        raise "No eligible users for #{email_type.titleize}. All invited users have already received this email type."
      end
    end

    run = EventEmailRun.create!(
      event: event,
      email_type: email_type,
      audience: audience,
      status: "generating",
      special_instructions: special_instructions,
      static_subject: static_subject,
      static_body: static_body,
      triggered_by: triggered_by,
      total_count: users.size,
      generation_started_at: Time.current
    )

    # Bulk insert UserEmail records with dual FK (event_email_run + event_invitation)
    audience_only_types = %w[save_the_date waitlist_invite static_content]
    invitations_by_user_id = email_type.in?(audience_only_types) ? {} : event.event_invitations.index_by(&:user_id)
    now = Time.current
    attrs = users.map do |user|
      invitation = invitations_by_user_id[user.id]
      reply_token = loop {
        token = SecureRandom.alphanumeric(10).downcase
        break token unless UserEmail.where(reply_token: token).exists?
      }
      {
        event_email_run_id: run.id,
        event_invitation_id: invitation&.id,
        user_id: user.id,
        email_type: "event_#{email_type}",
        status: "pending",
        membership_status: user.membership&.status || "none",
        user_context: static_user_context(user, email_type),
        post_data: {},
        reply_token: reply_token,
        created_at: now,
        updated_at: now
      }
    end
    UserEmail.insert_all(attrs)

    # Set conversation_id = id for each inserted record (mirrors after_create callback)
    run.user_emails.where(conversation_id: nil).update_all("conversation_id = id")

    # Fan out generation jobs
    run.user_emails.where(status: "pending").find_each do |email|
      EventEmailGenerationJob.perform_later(email.id)
    end

    log "[EventEmailGenerationService].generate! - queued #{run.total_count} generation jobs"
    run
  end

  private

  # Pre-tag emails that skip LLM: waitlist_invite (always static),
  # static_content (admin-authored verbatim), and save_the_date thin profiles
  # (no essay data for personalization).
  def static_user_context(user, email_type)
    # Waitlist invites and static content are always static — no LLM personalization
    return { "use_static" => true } if email_type.in?(%w[waitlist_invite static_content])

    return {} unless email_type == "save_the_date"

    membership = user.membership
    return { "use_static" => true } if membership.nil?
    return {} if membership.status.in?(%w[active approved applied])

    # Draft — check if any essay data exists
    has_essays = ESSAY_FIELDS.any? { |f| membership.send(f).present? }
    has_essays ? {} : { "use_static" => true }
  end

  def eligible_users(event, email_type, audience: "all")
    case email_type
    when "save_the_date"
      already_sent_ids = UserEmail.where(email_type: "event_save_the_date")
        .joins(:event_email_run).where(event_email_runs: { event_id: event.id })
        .where(status: "sent").distinct.pluck(:user_id)

      # Hard-exclude rejected + expired + bounced users (blocked filtered by User.not_blocked)
      # Use left_joins so users without a membership record are included (NULL status)
      scope = User.real.not_blocked
        .left_joins(:membership)
        .where.not(memberships: { status: %w[rejected expired] })
        .or(User.real.not_blocked.left_joins(:membership).where(memberships: { id: nil }))
        .includes(:membership)
        .where.not(email_address: [nil, ""])
        .where.not(id: already_sent_ids)
        .where(member_of_press: false)

      # Pre-filter bounced emails (context builder also checks, but this avoids creating dead records)
      bounced = EmailEvent.bounced.select(:email_address).distinct
      scope = scope.where.not(email_address: bounced)

      case audience
      when "members_only"
        scope.where(memberships: { status: %w[active approved] })
      when "non_members_only"
        scope.where(memberships: { status: %w[draft applied] })
      else
        scope
      end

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
        .joins(:user).where(users: { member_of_press: false })
        .includes(:user)
        .where.not(user_id: already_sent_user_ids)
        .map(&:user)
        .compact

    when "follow_up"
      # Invited users still awaiting reply
      event.event_invitations
        .awaiting_reply
        .joins(:user).where(users: { member_of_press: false })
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
        .joins(:user).where(users: { member_of_press: false })
        .includes(:user)
        .where.not(user_id: already_sent_user_ids)
        .map(&:user)
        .compact
    when "waitlist_invite"
      already_sent_ids = UserEmail.where(email_type: "event_waitlist_invite")
        .joins(:event_email_run).where(event_email_runs: { event_id: event.id })
        .where(status: "sent").distinct.pluck(:user_id)

      # Exclude applied users — they can't do anything (app is under review).
      # Only target members (active/approved), drafts, and users with no membership.
      scope = User.real.not_blocked
        .left_joins(:membership)
        .where.not(memberships: { status: %w[rejected expired applied] })
        .or(User.real.not_blocked.left_joins(:membership).where(memberships: { id: nil }))
        .includes(:membership)
        .where.not(email_address: [nil, ""])
        .where.not(id: already_sent_ids)
        .where(member_of_press: false)

      bounced = EmailEvent.bounced.select(:email_address).distinct
      scope = scope.where.not(email_address: bounced)

      case audience
      when "members_only"
        scope.where(memberships: { status: %w[active approved] })
      when "non_members_only"
        scope.where(memberships: { status: "draft" })
      else
        scope
      end

    when "static_content"
      # Static content emails can be re-sent to the same user across runs
      # (different announcements over time), so we don't exclude previously
      # sent recipients. Audience filter is the only gate.
      scope = User.real.not_blocked
        .left_joins(:membership)
        .where.not(memberships: { status: %w[rejected expired] })
        .or(User.real.not_blocked.left_joins(:membership).where(memberships: { id: nil }))
        .includes(:membership)
        .where.not(email_address: [nil, ""])
        .where(member_of_press: false)

      bounced = EmailEvent.bounced.select(:email_address).distinct
      scope = scope.where.not(email_address: bounced)

      case audience
      when "members_only"
        scope.where(memberships: { status: %w[active approved] })
      when "non_members_only"
        scope.where(memberships: { status: %w[draft applied] })
      else
        scope
      end

    else
      []
    end
  end
end
