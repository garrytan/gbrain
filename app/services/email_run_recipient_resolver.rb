# Resolves the User scope for a GenericEmailRun.
#
# Builds a User scope from the run's `audience_filter` JSONB plus the run's
# email_type. Event-typed types (save_the_date / you_should_meet /
# waitlist_invite) dispatch to per-type scopes that mirror the legacy
# EventEmailGenerationService behavior. An empty filter on a non-event-typed
# run intentionally returns User.none — never accidentally email everyone.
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
    raise ArgumentError, "unknown run type: #{@run.class}" unless @run.is_a?(GenericEmailRun)
    resolve_generic_recipients
  end

  private

  def resolve_generic_recipients
    filter = @run.audience_filter || {}

    # Event-typed runs (event-attached + email_type in EVENT_TYPED_EMAIL_TYPES)
    # use type-driven recipient selection — same audience semantics as the
    # legacy EventEmailRun path. The audience_filter's `membership_status`
    # may further narrow members_only / non_members_only where the type
    # supports it (save_the_date, waitlist_invite). audience_choice is
    # irrelevant for event-typed runs — the email_type drives selection.
    if @run.event && @run.email_type.in?(GenericEmailRun::EVENT_TYPED_EMAIL_TYPES)
      return resolve_event_typed(filter)
    end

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
      .left_joins(:membership)
      .where(id: invitee_ids)
      .where.not(email_address: [nil, ""])

    # "Members on invite list" / "Non-members on invite list" narrowing.
    scope = apply_membership_narrowing(scope, filter)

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

  # Type-driven recipient selection for event-typed GenericEmailRun runs.
  # Mirrors EventEmailGenerationService#eligible_users so behavior is
  # identical to the legacy path. Already-sent exclusion checks BOTH
  # event_email_runs and generic_email_runs so a user who got the type via
  # the old path is still excluded from a new generic-path send.
  def resolve_event_typed(filter)
    event = @run.event
    case @run.email_type
    when "save_the_date"
      apply_membership_narrowing(save_the_date_scope(event), filter)
    when "you_should_meet"
      apply_membership_narrowing(you_should_meet_scope(event), filter)
    when "waitlist_invite"
      apply_membership_narrowing(waitlist_invite_scope(event), filter)
    else
      User.none
    end
  end

  # Already-sent exclusion across BOTH run tables. Necessary during the
  # deploy window: between migration finishing and SolidQueue draining
  # any in-flight legacy EventEmail* jobs, new user_emails could still land
  # on event_email_run_id and stay there. Reading only the generic side
  # would let those legacy sends slip through and cause duplicate sends.
  # The legacy raw-SQL join can be dropped once the table-drop follow-up
  # TODO ships and event_email_runs is gone (the EventEmailRun AR model
  # is already deleted, so the join goes through raw SQL).
  def already_sent_user_ids(event, email_type)
    via_generic = UserEmail.joins(:generic_email_run)
      .where(generic_email_runs: { event_id: event.id, email_type: email_type })
      .where(status: "sent")
      .distinct.pluck(:user_id)
    via_event = ActiveRecord::Base.connection.select_values(
      ActiveRecord::Base.sanitize_sql_array([
        "SELECT DISTINCT ue.user_id FROM user_emails ue " \
        "INNER JOIN event_email_runs eer ON eer.id = ue.event_email_run_id " \
        "WHERE eer.event_id = ? AND eer.email_type = ? AND ue.status = 'sent'",
        event.id, email_type
      ])
    ).map(&:to_i)
    (via_generic + via_event).uniq
  end

  def save_the_date_scope(event)
    excluded_ids = already_sent_user_ids(event, "save_the_date")

    scope = User.real.not_blocked
      .left_joins(:membership)
      .where("memberships.id IS NULL OR memberships.status NOT IN (?)", %w[rejected expired])
      .includes(:membership)
      .where.not(email_address: [nil, ""])
      .where.not(id: excluded_ids)
      .where(member_of_press: false)

    bounced = EmailEvent.bounced.select(:email_address).distinct
    scope.where.not(email_address: bounced)
  end

  def you_should_meet_scope(event)
    excluded_ids = already_sent_user_ids(event, "you_should_meet")
    invitee_ids = event.event_invitations.confirmed.pluck(:user_id) - excluded_ids

    scope = User.real.not_blocked
      .left_joins(:membership)
      .where(id: invitee_ids)
      .where(member_of_press: false)
      .where.not(email_address: [nil, ""])

    bounced = EmailEvent.bounced.select(:email_address).distinct
    scope.where.not(email_address: bounced)
  end

  def waitlist_invite_scope(event)
    excluded_ids = already_sent_user_ids(event, "waitlist_invite")

    # Exclude applied users — their app is under review, they can't act.
    # Targets members (active/approved), drafts, and users with no membership.
    scope = User.real.not_blocked
      .left_joins(:membership)
      .where("memberships.id IS NULL OR memberships.status NOT IN (?)", %w[rejected expired applied])
      .includes(:membership)
      .where.not(email_address: [nil, ""])
      .where.not(id: excluded_ids)
      .where(member_of_press: false)

    bounced = EmailEvent.bounced.select(:email_address).distinct
    scope.where.not(email_address: bounced)
  end

  # Narrow an event-typed scope by audience_filter.membership_status.
  # ["member"] → only active/approved.
  # ["non_member"] → not active/approved (drafts, applied, no membership).
  #   NOTE: This is a slight broadening from the legacy EventEmailRun
  #   semantics, where "non_members_only" was a whitelist of [draft, applied]
  #   for save_the_date and [draft] for waitlist_invite. The new
  #   complement-based definition matches what admins intuitively mean by
  #   "non-members" (everyone who isn't a member, including users with no
  #   membership row at all). Prod data: zero historical EventEmailRun rows
  #   used non_members_only, so no migration impact.
  # Empty / both / nil → no narrowing.
  def apply_membership_narrowing(scope, filter)
    keys = Array(filter && filter["membership_status"])
    return scope if keys.empty?

    member = keys.include?("member")
    non_member = keys.include?("non_member")

    if member && non_member
      scope
    elsif member
      scope.where(memberships: { status: MEMBER_STATUSES })
    elsif non_member
      scope.where("memberships.id IS NULL OR memberships.status NOT IN (?)", MEMBER_STATUSES)
    else
      scope
    end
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
