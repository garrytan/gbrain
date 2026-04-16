# Rebuilds the recipient cohort that an earlier GenericEmailRun silently
# dropped, and creates a review-gated follow-up run for them.
#
# Context (2026-04-16): run 4 ("Lurie Event Initial Invite Take 2 Full")
# used EmailRunRecipientResolver's INNER JOIN on memberships with a status
# whitelist, so users without a membership row were excluded — 864 eligible
# recipients missed. This service captures the corrected cohort logic
# (exclude-list instead of whitelist) plus the safety invariants the rake
# task asserts before enqueuing any work.
#
# Usage:
#   service = LurieMissedCohortService.new(source_run_id: 4)
#   service.cohort_ids         # Array<Integer> — the rebuilt cohort
#   service.invariants         # Hash — zero-expected safety counters
#   service.invariants_clean?  # true iff every invariant counter is zero
#   run = service.create_run!  # creates a review-gated GenericEmailRun
class LurieMissedCohortService
  EXCLUDED_MEMBERSHIP_STATUSES = %w[rejected archived blocked].freeze

  class InvariantViolation < StandardError
    attr_reader :invariants

    def initialize(invariants)
      @invariants = invariants
      super("cohort contains disallowed users: #{invariants.inspect}")
    end
  end

  def initialize(source_run_id:)
    @source_run = GenericEmailRun.find(source_run_id)
  end

  attr_reader :source_run

  def cohort_ids
    @cohort_ids ||= compute_cohort_ids
  end

  # Hash<Symbol, Integer>. Each value MUST be zero for the cohort to be
  # safe to send — any non-zero counter means the cohort query drifted
  # from the resolver's hard-safety filters and we'd leak a send to
  # someone who shouldn't receive it.
  def invariants
    @invariants ||= compute_invariants
  end

  def invariants_clean?
    invariants.values.all?(&:zero?)
  end

  def create_run!
    raise InvariantViolation, invariants unless invariants_clean?

    GenericEmailRun.create!(
      name: "#{source_run.name} — Missed Cohort",
      email_type: source_run.email_type,
      event_id: source_run.event_id,
      special_instructions: source_run.special_instructions,
      blocks: source_run.blocks,
      audience_filter: {
        "audience_choice" => "specific_user_ids",
        "user_ids" => cohort_ids,
        "source_run_id" => source_run.id
      },
      status: "pending",
      triggered_by: "rake:lurie:send_missed_cohort"
    )
  end

  private

  def compute_cohort_ids
    already_sent_ids = source_run.user_emails.pluck(:user_id)

    User.real.not_blocked
      .left_joins(:membership)
      .where("memberships.id IS NULL OR memberships.status NOT IN (?)", EXCLUDED_MEMBERSHIP_STATUSES)
      .where.not(email_address: [nil, ""])
      .where(member_of_press: false)
      .where(event_notifications: true)
      .where.not(email_address: bounced_emails_subquery)
      .where.not(id: already_sent_ids)
      .pluck(:id)
      .sort
  end

  def compute_invariants
    ids = cohort_ids
    {
      overlap_with_source_run: UserEmail.where(generic_email_run_id: source_run.id, user_id: ids).count,
      press_in_cohort: User.where(id: ids, member_of_press: true).count,
      admin_blocked_in_cohort: User.where(id: ids).where.not(blocked_at: nil).count,
      event_unsubscribed_in_cohort: User.where(id: ids, event_notifications: false).count,
      bounced_in_cohort: User.where(id: ids, email_address: bounced_emails_subquery).count
    }
  end

  def bounced_emails_subquery
    EmailEvent.bounced.select(:email_address).distinct
  end
end
