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

  # Which user flag gates delivery for a given run? Generic runs attached
  # to an event fall under the Events category (users with
  # event_notifications=false have opted out of event-related mail).
  # Generic runs without an event are marketing/announcement blasts and
  # fall under the All-others category (marketing_notifications).
  # Event mailer runs always use event_notifications.
  def self.unsubscribe_flag_for(run)
    case run
    when GenericEmailRun
      run.event_id.present? ? :event_notifications : :marketing_notifications
    else
      :event_notifications
    end
  end

  def unsubscribe_flag_for(run)
    self.class.unsubscribe_flag_for(run)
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

    # "ActBlue contributors" audience — everyone confirmed for the event.
    # Includes non-members comped via webhook and shadow users, since the
    # processor auto-confirms paid webhooks above min tier.
    if filter["audience_choice"] == "actblue_contributors" && @run.event
      return resolve_actblue_contributors(filter)
    end

    # "Not yet RSVPed" — the standard Members + Non-Members audience minus
    # anyone already confirmed for the attached event. Useful for nudging
    # people who got the initial blast but haven't paid yet. Only meaningful
    # when an event is attached.
    if filter["audience_choice"] == "not_rsvped" && @run.event
      return resolve_not_rsvped(filter)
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

    if filter.fetch("exclude_unsubscribed", true)
      scope = scope.where(unsubscribe_flag_for(@run) => true)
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

  def resolve_actblue_contributors(filter)
    contributor_ids = @run.event.event_invitations
      .where(status: "confirmed")
      .pluck(:user_id)

    # Deliberately skip User.real — shadow users (discovered_via set) were
    # created BY the ActBlue webhook with the donor's real email address.
    # They ARE the people we want to email; filtering them out would drop
    # every contributor we don't have a prior real signup for.
    scope = User.not_blocked
      .where(id: contributor_ids)
      .where.not(email_address: [nil, ""])

    # Honor the same opt-out filters every other audience applies. Dropping
    # these would send to users the UI says are excluded (press flag,
    # event-email unsubscribe), which is a trust regression.
    if filter.fetch("exclude_press", true)
      scope = scope.where(member_of_press: false)
    end

    if filter.fetch("exclude_unsubscribed", true)
      scope = scope.where(unsubscribe_flag_for(@run) => true)
    end

    bounced = EmailEvent.bounced.select(:email_address).distinct
    scope = scope.where.not(email_address: bounced)

    if (n = filter["limit"]).is_a?(Integer) && n.positive?
      scope = scope.order(:id).limit(n)
    end

    scope
  end

  # Same base set as all-members + non-members (real signups with active or
  # no membership), minus anyone with a confirmed invitation to the attached
  # event. For ActBlue events this answers "who did we blast that hasn't
  # paid yet?" — the count shrinks as contributors come in. Honors a
  # caller-supplied `membership_status` array so "Members only — not yet
  # RSVPed" narrows to members.
  def resolve_not_rsvped(filter)
    cohort = Array(filter["membership_status"]).presence || %w[member non_member]
    scope = membership_scope(cohort)
    return User.none if scope.nil?

    # Correlated NOT EXISTS keeps the planner happy whether the confirmed
    # cohort is 76 or 76,000 — no materialized IN(...) list of user_ids.
    scope = scope.where(
      "NOT EXISTS (SELECT 1 FROM event_invitations ei WHERE ei.user_id = users.id AND ei.event_id = ? AND ei.status = 'confirmed')",
      @run.event.id
    )

    if filter.fetch("exclude_press", true)
      scope = scope.where(member_of_press: false)
    end

    if filter.fetch("exclude_unsubscribed", true)
      scope = scope.where(unsubscribe_flag_for(@run) => true)
    end

    bounced = EmailEvent.bounced.select(:email_address).distinct
    scope = scope.where.not(email_address: bounced)

    if (n = filter["limit"]).is_a?(Integer) && n.positive?
      scope = scope.order(:id).limit(n)
    end

    scope
  end
end
