# Resolves the User scope for a batch email run.
#
# - For EventEmailRun: delegates to the existing EventEmailGenerationService
#   eligibility logic (same audience semantics: "all" / "members_only" /
#   "non_members_only").
# - For GenericEmailRun: builds a User scope from the run's `audience_filter`
#   JSONB. An empty filter intentionally returns User.none — never accidentally
#   email everyone.
class EmailRunRecipientResolver
  MEMBERSHIP_STATUS_GROUPS = {
    "member" => %w[active approved],
    "non_member" => %w[draft applied],
    "draft" => %w[draft],
    "applied" => %w[applied]
  }.freeze

  def initialize(run)
    @run = run
  end

  def users
    case @run
    when EventEmailRun
      resolve_event_recipients
    when GenericEmailRun
      resolve_generic_recipients
    else
      raise ArgumentError, "unknown run type: #{@run.class}"
    end
  end

  private

  def resolve_event_recipients
    # Delegate to the existing generator's eligibility logic so we don't
    # duplicate the (already-tested) per-email-type filters.
    service = EventEmailGenerationService.new
    service.send(:eligible_users, @run.event, @run.email_type, audience: @run.audience)
  end

  def resolve_generic_recipients
    filter = @run.audience_filter || {}
    return User.none if filter.empty?

    # "Event invite list" audience — only valid when the run has an event
    # attached. Targets the event's invitation list directly, matching the
    # old EventEmailRun initial_invite flow's recipient set. Still excludes
    # bounced addresses and honors the optional limit.
    if filter["audience_choice"] == "event_invite_list" && @run.event
      return resolve_event_invite_list(filter)
    end

    # Caller-supplied user ID cohort — the recipient set is exactly the
    # provided IDs minus hard-safety filters (admin-blocked, bounced, no
    # email). Used for one-off sends where the cohort was pre-vetted
    # upstream (e.g. re-targeting users missed by a prior run).
    if filter["audience_choice"] == "specific_user_ids"
      return resolve_specific_user_ids(filter)
    end

    statuses = Array(filter["membership_status"])
      .flat_map { |key| MEMBERSHIP_STATUS_GROUPS[key.to_s] || [] }
      .uniq

    return User.none if statuses.empty?

    scope = User.real.not_blocked
      .left_joins(:membership)
      .where(memberships: { status: statuses })
      .where.not(email_address: [nil, ""])

    if filter.fetch("exclude_press", true)
      scope = scope.where(member_of_press: false)
    end

    if filter.fetch("exclude_unsubscribed", true) && User.column_names.include?("event_notifications")
      scope = scope.where(event_notifications: true)
    end

    bounced = EmailEvent.bounced.select(:email_address).distinct
    scope = scope.where.not(email_address: bounced)

    if (n = filter["limit"]).is_a?(Integer) && n.positive?
      scope = scope.order(:id).limit(n)
    end

    scope
  end

  def resolve_specific_user_ids(filter)
    ids = Array(filter["user_ids"]).map(&:to_i).uniq
    return User.none if ids.empty?

    scope = User.real.not_blocked
      .where(id: ids)
      .where.not(email_address: [nil, ""])

    bounced = EmailEvent.bounced.select(:email_address).distinct
    scope = scope.where.not(email_address: bounced)

    scope
  end

  def resolve_event_invite_list(filter)
    invitee_ids = @run.event.event_invitations
      .where(status: "awaiting_reply")
      .pluck(:user_id)

    scope = User.real.not_blocked
      .where(id: invitee_ids)
      .where.not(email_address: [nil, ""])

    bounced = EmailEvent.bounced.select(:email_address).distinct
    scope = scope.where.not(email_address: bounced)

    if (n = filter["limit"]).is_a?(Integer) && n.positive?
      scope = scope.order(:id).limit(n)
    end

    scope
  end
end
