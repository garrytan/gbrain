require "test_helper"

class EmailRunRecipientResolverTest < ActiveSupport::TestCase
  test "GenericEmailRun with empty filter returns User.none" do
    run = GenericEmailRun.new(name: "x", audience_filter: {})
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with member filter returns active members" do
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => ["member"] })
    relation = EmailRunRecipientResolver.new(run).users
    assert_kind_of ActiveRecord::Relation, relation
    statuses = relation.joins(:membership).pluck("memberships.status").uniq
    assert (statuses - %w[active approved]).empty?, "Got unexpected statuses: #{statuses}"
  end

  test "GenericEmailRun excludes press by default" do
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => %w[member non_member] })
    relation = EmailRunRecipientResolver.new(run).users
    assert relation.where(member_of_press: true).none?
  end

  test "GenericEmailRun honors exclude_press: false" do
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "membership_status" => %w[member non_member], "exclude_press" => false }
    )
    relation = EmailRunRecipientResolver.new(run).users
    assert_kind_of ActiveRecord::Relation, relation
  end

  test "GenericEmailRun excludes unsubscribed by default" do
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "membership_status" => %w[member non_member] }
    )
    relation = EmailRunRecipientResolver.new(run).users
    assert relation.where(event_notifications: false).none?
  end

  test "GenericEmailRun returns none when membership_status is empty array" do
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => [] })
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun member+non_member includes users with no membership row" do
    u = users(:regular_user)
    u.membership&.destroy
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => %w[member non_member] })
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun non_member alone includes users with no membership row" do
    u = users(:regular_user)
    u.membership&.destroy
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => ["non_member"] })
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun non_member alone includes applied/draft memberships" do
    u = users(:applicant_user)
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => ["non_member"] })
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun member alone excludes users with no membership row" do
    u = users(:regular_user)
    u.membership&.destroy
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => ["member"] })
    assert_not_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun excludes rejected/archived/blocked memberships regardless of selector" do
    u = users(:regular_user)
    u.membership&.destroy
    m = Membership.new(user: u, status: "rejected")
    m.save!(validate: false)

    %w[member non_member].each do |key|
      run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => [key] })
      assert_not_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id, "failed for selector #{key}"
    end

    run_both = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => %w[member non_member] })
    assert_not_includes EmailRunRecipientResolver.new(run_both).users.pluck(:id), u.id, "failed for member+non_member"
  end

  test "GenericEmailRun with specific_user_ids returns exactly those users" do
    u1 = users(:regular_user)
    u2 = users(:two)
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u1.id, u2.id] }
    )
    ids = EmailRunRecipientResolver.new(run).users.pluck(:id)
    assert_equal [u1.id, u2.id].sort, ids.sort
  end

  test "GenericEmailRun with specific_user_ids still drops blocked users" do
    u = users(:regular_user)
    u.update!(blocked_at: Time.current)
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u.id] }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with specific_user_ids still drops users with blank email" do
    u = users(:regular_user)
    u.update_columns(email_address: "", canonical_email: "")
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u.id] }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with specific_user_ids still drops bounced addresses" do
    u = users(:regular_user)
    EmailEvent.create!(event_type: "bounced", email_address: u.email_address, user_id: u.id)
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u.id] }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with specific_user_ids and empty list returns none" do
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [] }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with specific_user_ids returns users with no membership row" do
    u = users(:regular_user)
    u.membership&.destroy
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u.id] }
    )
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "EventEmailRun delegates to EventEmailGenerationService eligibility" do
    run = event_email_runs(:ready_event_run)
    expected = EventEmailGenerationService.new.send(:eligible_users, run.event, run.email_type, audience: run.audience)
    actual = EmailRunRecipientResolver.new(run).users
    assert_equal expected.map(&:id).sort, actual.map(&:id).sort
  end

  test "raises on unknown run type" do
    assert_raises(ArgumentError) do
      EmailRunRecipientResolver.new(Object.new).users
    end
  end
end
