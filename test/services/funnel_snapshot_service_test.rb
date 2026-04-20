require "test_helper"

class FunnelSnapshotServiceTest < ActiveSupport::TestCase
  setup do
    @service = FunnelSnapshotService.new
    @newsroom = newsrooms(:garrys_list)
    FunnelSnapshot.delete_all
    Ahoy::Visit.delete_all
  end

  teardown do
    Ahoy::Visit.delete_all
  end

  # ─── record_today ──────────────────────────────────────────

  test "record_today creates snapshots for every newsroom with visitor counts from Ahoy" do
    create_visit(newsroom: @newsroom, started_at: Time.current, token: "v1")
    create_visit(newsroom: @newsroom, started_at: Time.current, token: "v2")
    create_visit(newsroom: @newsroom, started_at: Time.current, token: "v1") # dupe visitor

    user = User.create!(email_address: "funnel-today@test.com", created_at: Time.current)
    membership = Membership.create!(
      user: user, status: "applied", membership_type: "standard",
      location: "SF", civic_issues: "Housing", applied_at: Time.current,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    @service.record_today

    snapshot = FunnelSnapshot.find_by!(date: Date.current, newsroom_id: @newsroom.id)
    assert_equal 2, snapshot.visitors
    assert snapshot.signups >= 1
    assert snapshot.applications >= 1

    # Every newsroom gets a row, even if visitors are zero.
    assert_equal Newsroom.count, FunnelSnapshot.where(date: Date.current).count
  ensure
    membership&.destroy
    user&.destroy
  end

  test "record_today upserts existing row for today" do
    FunnelSnapshot.create!(
      date: Date.current, newsroom_id: @newsroom.id,
      visitors: 100, signups: 5, applications: 2
    )
    create_visit(newsroom: @newsroom, started_at: Time.current, token: "v1")

    @service.record_today

    assert_equal 1, FunnelSnapshot.where(date: Date.current, newsroom_id: @newsroom.id).count
    snapshot = FunnelSnapshot.find_by!(date: Date.current, newsroom_id: @newsroom.id)
    assert_equal 1, snapshot.visitors
  end

  test "record_today sets visitors to 0 when Ahoy has no visits for that newsroom" do
    @service.record_today

    snapshot = FunnelSnapshot.find_by!(date: Date.current, newsroom_id: @newsroom.id)
    assert_equal 0, snapshot.visitors
  end

  test "record_today only records signups/applications against default newsroom" do
    user = User.create!(email_address: "secondary@test.com", created_at: Time.current)
    Membership.create!(
      user: user, status: "applied", membership_type: "standard",
      location: "SF", civic_issues: "x", applied_at: Time.current,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    @service.record_today

    other = Newsroom.where.not(id: Newsroom.default.id).first
    if other
      other_snap = FunnelSnapshot.find_by!(date: Date.current, newsroom_id: other.id)
      assert_equal 0, other_snap.signups
      assert_equal 0, other_snap.applications
    end
  end

  # ─── backfill ──────────────────────────────────────────────

  test "backfill creates rows for past dates across all newsrooms" do
    @service.backfill(days: 3)

    expected = 3 * Newsroom.count
    assert_equal expected, FunnelSnapshot.count
    [3.days.ago, 2.days.ago, 1.day.ago].each do |d|
      assert FunnelSnapshot.exists?(date: d.to_date, newsroom_id: @newsroom.id)
    end
    refute FunnelSnapshot.exists?(date: Date.current)
  end

  test "backfill overwrites existing rows with current Ahoy count" do
    # The skip-if-visitors-present guard was removed once the visitor source
    # moved from PostHog (expensive API) to Ahoy (cheap local query). Backfill
    # now always re-upserts so corrected/late-arriving data self-heals.
    FunnelSnapshot.create!(
      date: 2.days.ago.to_date, newsroom_id: @newsroom.id,
      visitors: 999, signups: 50, applications: 10
    )
    create_visit(newsroom: @newsroom, started_at: 2.days.ago.beginning_of_day + 4.hours, token: "v1")

    @service.backfill(days: 3)

    snapshot = FunnelSnapshot.find_by!(date: 2.days.ago.to_date, newsroom_id: @newsroom.id)
    assert_equal 1, snapshot.visitors, "stale visitor count should be overwritten with Ahoy count"
  end

  test "backfill accepts logger" do
    messages = []
    logger = ->(msg) { messages << msg }

    @service.backfill(days: 2, logger: logger)

    assert messages.any? { |m| m.include?("visitors:") }
  end

  private

  def create_visit(newsroom:, started_at:, token:)
    Ahoy::Visit.create!(
      visit_token: SecureRandom.uuid,
      visitor_token: token,
      started_at: started_at,
      newsroom_id: newsroom.id
    )
  end
end
