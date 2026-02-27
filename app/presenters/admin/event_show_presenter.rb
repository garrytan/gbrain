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
      when "awaiting_reply"
        result = result.where(event_invitations: { status: "awaiting_reply" })
      when "confirmed"
        result = result.where(event_invitations: { status: "confirmed" })
      when "declined"
        result = result.where(event_invitations: { status: "declined" })
      when "failed"
        failed_ids = event_user_emails.where(status: "failed").select(:event_invitation_id)
        result = result.where(event_invitations: { id: failed_ids })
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
    @awaiting_count ||= event.event_invitations.awaiting_reply.count
  end

  def declined_count
    @declined_count ||= event.event_invitations.declined.count
  end

  def not_invited_count
    @not_invited_count ||= total_members - confirmed_count - awaiting_count - declined_count
  end

  def eligible_count
    @eligible_count ||= event.score_threshold.present? ? event.auto_invite_eligible_users.count : 0
  end

  def sent_email_count
    @sent_email_count ||= event_user_emails.where(status: "sent").count
  end

  def failed_count
    @failed_count ||= event_user_emails.where(status: "failed").count
  end

  def bounced_count
    @bounced_count ||= event_user_emails.where(status: "bounced").count
  end

  def untracked_count
    @untracked_count ||= event.event_invitations
      .where("drip_step >= 1")
      .where.not(id: UserEmail.where(email_type: "event_invitation").select(:event_invitation_id))
      .count
  end

  def email_statuses
    @email_statuses ||= UserEmail.where(email_type: "event_invitation", event_invitation_id: event.event_invitation_ids)
      .order(created_at: :desc)
      .group_by(&:event_invitation_id)
      .transform_values(&:first)
  end

  private

  def base_members_query
    User.joins(:membership).where(memberships: { status: %w[approved active] })
      .includes(:membership, :applicant_screening)
      .left_joins(:event_invitations)
      .where("event_invitations.event_id = ? OR event_invitations.event_id IS NULL", event.id)
      .select("users.*, event_invitations.id AS invitation_id, event_invitations.status AS invitation_status, event_invitations.responded_at AS invitation_responded_at, event_invitations.drip_step AS invitation_drip_step")
      .order("users.name ASC")
  end

  def event_user_emails
    @event_user_emails ||= UserEmail.where(email_type: "event_invitation", event_invitation_id: event.event_invitation_ids)
  end
end
