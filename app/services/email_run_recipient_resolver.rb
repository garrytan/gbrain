# Resolves the User scope for a batch email run.
#
# - For EventEmailRun: delegates to the existing EventEmailGenerationService
#   eligibility logic (same audience semantics: "all" / "members_only" /
#   "non_members_only").
# - For GenericEmailRun: builds a User scope from the run's `audience_filter`
#   JSONB. An empty filter intentionally returns User.none — never accidentally
#   email everyone.
class EmailRunRecipientResolver
  # Users with an active or approved membership.
  MEMBER_STATUSES = %w[active approved].freeze

  # Memberships that should NEVER receive email regardless of audience
  # selector. rejected = we declined them. archived = account dormant.
  # blocked = explicit membership-level block.
  EXCLUDED_MEMBERSHIP_STATUSES = %w[rejected archived blocked].freeze

  # Legacy fine-grained membership_status keys (used by older saved runs).
  # "member" and "non_member" are handled directly by membership_scope and
  # are intentionally NOT in this map — they have richer semantics than a
  # simple whitelist can express.
  LEGACY_MEMBERSHIP_STATUS_GROUPS = {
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
    # upstream.
    if filter["audience_choice"] == "specific_user_ids"
      return resolve_specific_user_ids(filter)
    end

    scope = membership_scope(filter["membership_status"])
    return User.none if scope.nil?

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

  # Builds the base user scope from the audience_filter's membership_status
  # selector.
  #
  # "member" = users whose membership is active/approved.
  # "non_member" = users who are NOT active/approved members — either they
  #   have no membership row at all, or their status is something else
  #   (draft, applied, etc.). This is a complement, not a whitelist, which
  #   is what "non-member" means in plain English and what admins expect
  #   when they pick that option.
  # "member" + "non_member" = everyone reasonable (any user with any
  #   non-excluded membership state, plus users with no membership row).
  # Legacy "draft"/"applied" keys fall through to a straight status
  #   whitelist for backwards compatibility.
  #
  # Regardless of selector, users with rejected/archived/blocked memberships
  # are always excluded — those are explicit "never email" states.
  #
  # Returns nil when the selector yields no recipients by construction
  # (empty keys, or legacy keys that match no known groups).
  def membership_scope(keys)
    keys = Array(keys)
    return nil if keys.empty?

    base = User.real.not_blocked
      .left_joins(:membership)
      .where.not(email_address: [nil, ""])
      .where("memberships.id IS NULL OR memberships.status NOT IN (?)", EXCLUDED_MEMBERSHIP_STATUSES)

    member = keys.include?("member")
    non_member = keys.include?("non_member")

    if member && non_member
      base
    elsif member
      base.where(memberships: { status: MEMBER_STATUSES })
    elsif non_member
      base.where("memberships.id IS NULL OR memberships.status NOT IN (?)", MEMBER_STATUSES)
    else
      statuses = keys.flat_map { |k| LEGACY_MEMBERSHIP_STATUS_GROUPS[k.to_s] || [] }.uniq
      statuses.empty? ? nil : base.where(memberships: { status: statuses })
    end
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
