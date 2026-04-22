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
    @confirmed_count ||= event.event_invitations.confirmed.sum(:seats)
  end

  def awaiting_count
    # Members-only: "awaiting reply" means "we contacted them and they
    # haven't said yes or no yet." Non-member and shadow-user review rows
    # also start as `awaiting_reply`, but they don't represent "waiting
    # for a member response" — they're in the review queue for a totally
    # different reason. Count only member-user rows here so the stat
    # matches what the organizer intuitively expects.
    @awaiting_count ||= member_scoped_awaiting_reply.count - not_contacted_count
  end

  def declined_count
    @declined_count ||= event.event_invitations.declined.count
  end

  # Invitations the webhook processor flagged for admin attention. Loads the
  # user in one shot so the view can render pills + action buttons without
  # N+1ing. Ordered oldest-first so the longest-waiting decisions bubble up.
  def review_invitations
    @review_invitations ||= event.event_invitations
      .needs_review
      .includes(user: :membership)
      .order(:created_at)
  end

  # Which filter tab should render active when the admin lands on the page
  # without an explicit ?status= param. "confirmed" when the event actually
  # has attendees so organizers see the most useful view first; "all" on
  # empty events so a tab is always highlighted.
  def default_status_filter
    @default_status_filter ||= (confirmed_count.to_i.positive? ? "confirmed" : "all")
  end

  def needs_review_count
    # Excludes already-confirmed rows so the confirmed-member repeat-purchase
    # path (which flags an existing confirmed invitation without changing its
    # status) doesn't double-count seats that confirmed_count already owns.
    # See Event#pending_review_count for the full rationale.
    @needs_review_count ||= event.event_invitations
      .needs_review
      .where.not(status: "confirmed")
      .sum(:seats)
  end

  # Unified needs-review webhook rows (most recent 50) + their count. Single
  # relation, two cheap terminal ops — one query for count, one for load.
  # Used by the _needs_review partial.
  def needs_review_webhook_rows
    @needs_review_webhook_rows ||= needs_review_webhook_scope
      .recent
      .includes(event_invitation: { user: :membership })
      .limit(50)
  end

  def needs_review_webhook_count
    @needs_review_webhook_count ||= needs_review_webhook_scope.count
  end

  # Deprecated — confirmed non-member attendees are now folded into the main
  # `members` list via `base_members_query`. Kept for any external callers
  # but returns an empty array so the view can be simplified.
  def guest_attendees
    []
  end

  def not_invited_count
    # Scope to member-user invitations only. Before ActBlue webhook review,
    # every invitation belonged to a member and `event_invitations.count`
    # was always ≤ `total_members`. Now the processor creates invitations
    # for non-members and shadow users too, which would inflate (or even
    # flip negative) "Not on List" if we counted raw rows. This stat
    # answers "how many of our members aren't on the invite list" — the
    # right denominator is member-user invitations.
    @not_invited_count ||= total_members - event.event_invitations
      .joins(user: :membership)
      .where(memberships: { status: %w[approved active] })
      .count
  end

  def not_contacted_count
    # Members-only: "Not Contacted" means "a member we have on the invite
    # list but never sent the initial invite email to." Non-member and
    # shadow review rows live in awaiting_reply but shouldn't count here —
    # they'd inflate "Not Contacted" with rows that have nothing to do
    # with the email workflow. Same regression pattern as not_invited_count.
    @not_contacted_count ||= member_scoped_awaiting_reply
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

  # Webhook rows that actually need organizer attention. Starts from the
  # ActblueWebhookEvent `needs_attention` scope (non-benign match_status,
  # unresolved) and filters out rows whose linked invitation is already
  # resolved (status=confirmed AND needs_review=false). Those rows are
  # effectively done — the processor / backfill auto-confirmed them and
  # there's nothing left for the organizer to do.
  def needs_review_webhook_scope
    ActblueWebhookEvent
      .needs_attention
      .where(event: event)
      .left_outer_joins(:event_invitation)
      .where(
        "event_invitations.id IS NULL OR " \
        "event_invitations.status != 'confirmed' OR " \
        "event_invitations.needs_review = true"
      )
  end

  # Member-scoped `awaiting_reply` relation. Used by both `awaiting_count`
  # and `not_contacted_count` to avoid counting non-member / shadow-user
  # review rows that happen to sit in `awaiting_reply` status.
  def member_scoped_awaiting_reply
    event.event_invitations.awaiting_reply
      .joins(user: :membership)
      .where(memberships: { status: %w[approved active] })
  end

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

  # Unified attendees query: active members AND anyone with a confirmed
  # invitation for this event (non-members comped in via ActBlue, shadow
  # users created from webhooks). Previously non-members were rendered in a
  # separate "Additional attendees" card; folding them into one list lets
  # badges on member_pill tell the whole story (Member / Non-member / Shadow
  # user / Custom amount) with inline payment amounts on paid rows.
  def base_members_query
    User
      .joins(ActiveRecord::Base.sanitize_sql_array([
        "LEFT OUTER JOIN event_invitations ON event_invitations.user_id = users.id AND event_invitations.event_id = ?",
        event.id
      ]))
      .joins("LEFT OUTER JOIN memberships ON memberships.user_id = users.id")
      .where(
        "memberships.status IN ('approved', 'active') OR event_invitations.status = 'confirmed'"
      )
      .includes(:membership, :applicant_screening)
      .select(
        "users.*",
        "event_invitations.id AS invitation_id",
        "event_invitations.status AS invitation_status",
        "event_invitations.responded_at AS invitation_responded_at",
        "event_invitations.confirmed_at AS invitation_confirmed_at",
        "event_invitations.payment_status AS invitation_payment_status",
        "event_invitations.amount_cents AS invitation_amount_cents",
        "event_invitations.actblue_tier_name AS invitation_tier_name",
        "event_invitations.review_reason AS invitation_review_reason",
        "event_invitations.needs_review AS invitation_needs_review",
        "#{initial_invite_subquery} AS initial_invite_count",
        "#{follow_up_subquery} AS follow_up_count",
        "#{ysm_subquery} AS ysm_count"
      )
      .order("users.name ASC")
      .distinct
  end
end
