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
