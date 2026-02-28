require "test_helper"

class FunnelSnapshotServiceTest < ActiveSupport::TestCase
  setup do
    @service = FunnelSnapshotService.new
    FunnelSnapshot.delete_all
    stub_posthog_response(1234)
  end

  # ─── record_today ──────────────────────────────────────────

  test "record_today creates snapshot with correct counts" do
    user = User.create!(email_address: "funnel-today@test.com", created_at: Time.current)
    membership = Membership.create!(
      user: user, status: "applied", membership_type: "standard",
      location: "SF", civic_issues: "Housing", applied_at: Time.current,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    @service.record_today

    snapshot = FunnelSnapshot.find_by!(date: Date.current)
    assert_equal 1234, snapshot.visitors
    assert snapshot.signups >= 1, "Expected at least 1 signup"
    assert snapshot.applications >= 1, "Expected at least 1 application"
  ensure
    membership&.destroy
    user&.destroy
  end

  test "record_today upserts existing row for today" do
    FunnelSnapshot.create!(date: Date.current, visitors: 100, signups: 5, applications: 2)

    @service.record_today

    assert_equal 1, FunnelSnapshot.where(date: Date.current).count
    snapshot = FunnelSnapshot.find_by!(date: Date.current)
    assert_equal 1234, snapshot.visitors
  end

  test "record_today sets visitors nil when PostHog fails" do
    Net::HTTP.any_instance.stubs(:request).raises(Net::ReadTimeout)

    @service.record_today

    snapshot = FunnelSnapshot.find_by!(date: Date.current)
    assert_nil snapshot.visitors
    assert_kind_of Integer, snapshot.signups
  end

  # ─── backfill ──────────────────────────────────────────────

  test "backfill creates rows for past dates" do
    @service.backfill(days: 3)

    # Should create rows for 3.days.ago, 2.days.ago, yesterday (not today)
    assert_equal 3, FunnelSnapshot.count
    assert FunnelSnapshot.exists?(date: 3.days.ago.to_date)
    assert FunnelSnapshot.exists?(date: 2.days.ago.to_date)
    assert FunnelSnapshot.exists?(date: 1.day.ago.to_date)
    refute FunnelSnapshot.exists?(date: Date.current)
  end

  test "backfill skips dates with existing non-nil visitors" do
    FunnelSnapshot.create!(date: 2.days.ago.to_date, visitors: 999, signups: 50, applications: 10)

    @service.backfill(days: 3)

    # Original row should be untouched
    snapshot = FunnelSnapshot.find_by!(date: 2.days.ago.to_date)
    assert_equal 999, snapshot.visitors
    assert_equal 50, snapshot.signups
  end

  test "backfill retries dates with nil visitors" do
    FunnelSnapshot.create!(date: 2.days.ago.to_date, visitors: nil, signups: 50, applications: 10)

    @service.backfill(days: 3)

    snapshot = FunnelSnapshot.find_by!(date: 2.days.ago.to_date)
    assert_equal 1234, snapshot.visitors
  end

  test "backfill continues when PostHog fails for one date" do
    call_count = 0
    Net::HTTP.any_instance.stubs(:request).with { |req|
      call_count += 1
      true
    }.returns(stub(is_a?: false, code: "500", body: "error")).then
      .returns(posthog_success_response(100)).then
      .returns(posthog_success_response(200))

    @service.backfill(days: 3)

    assert_equal 3, FunnelSnapshot.count
    # At least one should have nil visitors (the failed one)
    assert FunnelSnapshot.where(visitors: nil).exists?
    # At least one should have non-nil visitors
    assert FunnelSnapshot.where.not(visitors: nil).exists?
  end

  test "backfill accepts logger" do
    messages = []
    logger = ->(msg) { messages << msg }

    @service.backfill(days: 2, logger: logger)

    assert messages.any? { |m| m.include?("visitors:") }, "Expected progress logging"
  end

  private

  def stub_posthog_response(count)
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_key")
    Net::HTTP.any_instance.stubs(:request).returns(posthog_success_response(count))
  end

  def posthog_success_response(count)
    stub(
      is_a?: true,
      body: { results: [[count]] }.to_json
    )
  end
end
