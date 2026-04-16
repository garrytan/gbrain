require "test_helper"

class LurieMissedCohortServiceTest < ActiveSupport::TestCase
  setup do
    @source_run = GenericEmailRun.create!(
      name: "Lurie Event Initial Invite Take 2 Full",
      email_type: "initial_invite",
      status: "sent",
      audience_filter: { "membership_status" => %w[member non_member] }
    )
  end

  test "cohort includes users with no membership row" do
    u = create_eligible_user(email_address: "no-membership@example.com")
    assert_nil u.membership
    assert_includes service.cohort_ids, u.id
  end

  test "cohort excludes users already in the source run" do
    u = create_eligible_user(email_address: "already-sent@example.com")
    UserEmail.create!(
      user: u, generic_email_run: @source_run,
      email_type: "generic", status: "sent",
      reply_token: SecureRandom.alphanumeric(10).downcase
    )
    assert_not_includes service.cohort_ids, u.id
  end

  test "cohort excludes rejected, archived, blocked memberships" do
    rej = create_eligible_user(email_address: "rejected@example.com")
    create_membership(user: rej, status: "rejected")
    arch = create_eligible_user(email_address: "archived@example.com")
    create_membership(user: arch, status: "archived")
    blk = create_eligible_user(email_address: "blocked-mem@example.com")
    create_membership(user: blk, status: "blocked")

    ids = service.cohort_ids
    assert_not_includes ids, rej.id
    assert_not_includes ids, arch.id
    assert_not_includes ids, blk.id
  end

  test "cohort excludes press users" do
    u = create_eligible_user(email_address: "press@example.com", member_of_press: true)
    assert_not_includes service.cohort_ids, u.id
  end

  test "cohort excludes admin-blocked users" do
    u = create_eligible_user(email_address: "admin-blocked@example.com", blocked_at: Time.current)
    assert_not_includes service.cohort_ids, u.id
  end

  test "cohort excludes users who unsubscribed from event notifications" do
    u = create_eligible_user(email_address: "unsub@example.com", event_notifications: false)
    assert_not_includes service.cohort_ids, u.id
  end

  test "cohort excludes users with bounced email addresses" do
    u = create_eligible_user(email_address: "bouncer@example.com")
    EmailEvent.create!(event_type: "bounced", email_address: u.email_address, user_id: u.id)
    assert_not_includes service.cohort_ids, u.id
  end

  test "invariants all zero for a clean cohort" do
    create_eligible_user(email_address: "clean@example.com")
    assert service.invariants_clean?
    assert service.invariants.values.all?(&:zero?)
  end

  test "create_run! creates a GenericEmailRun with specific_user_ids audience" do
    u = create_eligible_user(email_address: "target@example.com")
    run = service.create_run!

    assert_equal "pending", run.status
    assert_equal @source_run.email_type, run.email_type
    assert_equal @source_run.blocks, run.blocks
    assert_equal "specific_user_ids", run.audience_filter["audience_choice"]
    assert_includes run.audience_filter["user_ids"], u.id
    assert_equal @source_run.id, run.audience_filter["source_run_id"]
  end

  test "create_run! raises InvariantViolation when cohort is dirty" do
    u = create_eligible_user(email_address: "dirty@example.com")
    svc = service
    svc.cohort_ids # memoize
    svc.instance_variable_set(:@invariants, { overlap_with_source_run: 1 })

    assert_raises(LurieMissedCohortService::InvariantViolation) { svc.create_run! }
  end

  private

  def service
    LurieMissedCohortService.new(source_run_id: @source_run.id)
  end

  # Persists a Membership with only the columns relevant to the cohort
  # filter. Skips validations because the 80-char prose-field minimums are
  # orthogonal to what we're testing here (status filtering).
  def create_membership(user:, status:)
    m = Membership.new(user: user, status: status)
    m.save!(validate: false)
    m
  end

  # Creates a user that passes every cohort filter by default. Override any
  # attribute to opt a user OUT of the cohort for a specific test.
  def create_eligible_user(email_address:, **overrides)
    User.create!({
      email_address: email_address,
      canonical_email: email_address,
      member_of_press: false,
      event_notifications: true,
      password_digest: BCrypt::Password.create("password")
    }.merge(overrides))
  end
end
