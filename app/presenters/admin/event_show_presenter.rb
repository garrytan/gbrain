class Admin::EventShowPresenter
  attr_reader :event

  def initialize(event, status_filter)
    @event = event
    @status_filter = status_filter
  end

  def members
    @members ||= begin
      result = base_members_query
      case @status_filter
      when "not_invited"
        result = result.where(event_invitations: { id: nil })
      when "not_contacted"
        result = result.where(event_invitations: { status: "awaiting_reply" })
          .where("#{initial_invite_subquery} = 0")
      when "awaiting_reply"
        result = result.where(event_invitations: { status: "awaiting_reply" })
          .where("#{initial_invite_subquery} > 0")
      when "confirmed"
        result = result.where(event_invitations: { status: "confirmed" })
      when "declined"
        result = result.where(event_invitations: { status: "declined" })
      end
      result
    end
  end

  def total_members
    @total_members ||= User.joins(:membership).where(memberships: { status: %w[approved active] }).count
  end

  def confirmed_count
    @confirmed_count ||= event.event_invitations.confirmed.count
  end

  def awaiting_count
    @awaiting_count ||= event.event_invitations.awaiting_reply.count - not_contacted_count
  end

  def declined_count
    @declined_count ||= event.event_invitations.declined.count
  end

  def not_invited_count
    @not_invited_count ||= total_members - event.event_invitations.count
  end

  def not_contacted_count
    @not_contacted_count ||= event.event_invitations.awaiting_reply
      .where.not(user_id: sent_initial_invite_user_ids)
      .count
  end

  def eligible_count
    @eligible_count ||= event.score_threshold.present? ? event.auto_invite_eligible_users.count : 0
  end

  def paid_count
    @paid_count ||= event.event_invitations.paid.count
  end

  def total_revenue_cents
    @total_revenue_cents ||= event.event_invitations.paid.sum(:amount_cents)
  end

  def total_revenue
    format("$%.2f", total_revenue_cents.to_i / 100.0)
  end

  private

  def sent_initial_invite_user_ids
    @sent_initial_invite_user_ids ||= UserEmail
      .joins(:event_email_run)
      .where(email_type: "event_initial_invite", status: "sent", event_email_runs: { event_id: event.id })
      .distinct
      .pluck(:user_id)
  end

  def initial_invite_subquery
    ActiveRecord::Base.sanitize_sql_array([
      "(SELECT COUNT(*) FROM user_emails ue JOIN event_email_runs eer ON eer.id = ue.event_email_run_id WHERE ue.user_id = users.id AND eer.event_id = ? AND ue.email_type = 'event_initial_invite' AND ue.status = 'sent')",
      event.id
    ])
  end

  def follow_up_subquery
    ActiveRecord::Base.sanitize_sql_array([
      "(SELECT COUNT(*) FROM user_emails ue JOIN event_email_runs eer ON eer.id = ue.event_email_run_id WHERE ue.user_id = users.id AND eer.event_id = ? AND ue.email_type = 'event_follow_up' AND ue.status = 'sent')",
      event.id
    ])
  end

  def ysm_subquery
    ActiveRecord::Base.sanitize_sql_array([
      "(SELECT COUNT(*) FROM user_emails ue JOIN event_email_runs eer ON eer.id = ue.event_email_run_id WHERE ue.user_id = users.id AND eer.event_id = ? AND ue.email_type = 'event_you_should_meet' AND ue.status = 'sent')",
      event.id
    ])
  end

  def base_members_query
    User.joins(:membership).where(memberships: { status: %w[approved active] })
      .includes(:membership, :applicant_screening)
      .joins(ActiveRecord::Base.sanitize_sql_array([
        "LEFT OUTER JOIN event_invitations ON event_invitations.user_id = users.id AND event_invitations.event_id = ?",
        event.id
      ]))
      .select(
        "users.*",
        "event_invitations.id AS invitation_id",
        "event_invitations.status AS invitation_status",
        "event_invitations.responded_at AS invitation_responded_at",
        "event_invitations.confirmed_at AS invitation_confirmed_at",
        "event_invitations.payment_status AS invitation_payment_status",
        "event_invitations.amount_cents AS invitation_amount_cents",
        "event_invitations.actblue_tier_name AS invitation_tier_name",
        "#{initial_invite_subquery} AS initial_invite_count",
        "#{follow_up_subquery} AS follow_up_count",
        "#{ysm_subquery} AS ysm_count"
      )
      .order("users.name ASC")
  end
end
