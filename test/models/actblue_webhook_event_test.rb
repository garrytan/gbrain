require "test_helper"

class ActblueWebhookEventTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @event = events(:launch_party)
  end

  # ── validations ──────────────────────────────────────────────────────────

  test "requires a valid match_status" do
    row = ActblueWebhookEvent.new(match_status: "nonsense", received_at: Time.current)
    assert_not row.valid?
    assert_includes row.errors[:match_status], "is not included in the list"
  end

  test "requires received_at" do
    row = ActblueWebhookEvent.new(match_status: "processed")
    assert_not row.valid?
    assert_includes row.errors[:received_at], "can't be blank"
  end

  test "accepts every documented match_status" do
    ActblueWebhookEvent::MATCH_STATUSES.each do |status|
      row = ActblueWebhookEvent.new(match_status: status, received_at: Time.current)
      assert row.valid?, "#{status} should be valid but got errors: #{row.errors.full_messages}"
    end
  end

  # ── scopes ───────────────────────────────────────────────────────────────

  test "needs_attention excludes benign statuses and resolved rows" do
    needs       = make_row("unmatched_no_user")
    custom      = make_row("custom_amount")
    processed   = make_row("processed")
    skipped     = make_row("skipped_non_approved")
    already_ok  = make_row("unmatched_non_member", resolved_at: 1.hour.ago)

    ids = ActblueWebhookEvent.needs_attention.pluck(:id)
    assert_includes ids, needs.id
    assert_includes ids, custom.id
    assert_not_includes ids, processed.id
    assert_not_includes ids, skipped.id
    assert_not_includes ids, already_ok.id
  end

  test "recent orders by received_at desc" do
    older = make_row("processed", received_at: 2.hours.ago)
    newer = make_row("processed", received_at: 1.minute.ago)

    ordered = ActblueWebhookEvent.recent.where(id: [older.id, newer.id]).pluck(:id)
    assert_equal [newer.id, older.id], ordered
  end

  test "resolved returns only triaged rows" do
    resolved   = make_row("custom_amount", resolved_at: 1.hour.ago)
    unresolved = make_row("custom_amount")

    ids = ActblueWebhookEvent.resolved.pluck(:id)
    assert_includes ids, resolved.id
    assert_not_includes ids, unresolved.id
  end

  test "with_status filters by match_status" do
    processed = make_row("processed")
    custom    = make_row("custom_amount")

    assert_includes ActblueWebhookEvent.with_status("processed").pluck(:id), processed.id
    assert_not_includes ActblueWebhookEvent.with_status("processed").pluck(:id), custom.id
  end

  # ── predicates ───────────────────────────────────────────────────────────

  test "benign? is true for processed + skipped_non_approved" do
    assert make_row("processed").benign?
    assert make_row("skipped_non_approved").benign?
    assert_not make_row("custom_amount").benign?
    assert_not make_row("unmatched_no_user").benign?
  end

  test "needs_attention? is true for non-benign unresolved rows" do
    assert make_row("custom_amount").needs_attention?
    assert_not make_row("custom_amount", resolved_at: Time.current).needs_attention?
    assert_not make_row("processed").needs_attention?
  end

  # ── mark_resolved! ───────────────────────────────────────────────────────

  test "mark_resolved! stamps resolved_at and resolved_by" do
    row = make_row("custom_amount")
    assert_nil row.resolved_at
    row.mark_resolved!(@admin)
    row.reload
    assert_not_nil row.resolved_at
    assert_equal @admin, row.resolved_by
  end

  private

  def make_row(status, **overrides)
    ActblueWebhookEvent.create!(
      match_status: status,
      received_at:  overrides[:received_at] || Time.current,
      resolved_at:  overrides[:resolved_at]
    )
  end
end
