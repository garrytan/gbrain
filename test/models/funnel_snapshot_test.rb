require "test_helper"

class FunnelSnapshotTest < ActiveSupport::TestCase
  setup do
    FunnelSnapshot.delete_all
  end

  test "totals_for sums over date range" do
    FunnelSnapshot.create!(date: 2.days.ago.to_date, visitors: 100, signups: 10, applications: 5)
    FunnelSnapshot.create!(date: 1.day.ago.to_date, visitors: 200, signups: 20, applications: 10)
    FunnelSnapshot.create!(date: Date.current, visitors: 50, signups: 5, applications: 2)

    totals = FunnelSnapshot.totals_for(7)
    assert_equal 350, totals[:visitors]
    assert_equal 35, totals[:signups]
    assert_equal 17, totals[:applications]
  end

  test "totals_for excludes rows outside range" do
    FunnelSnapshot.create!(date: 10.days.ago.to_date, visitors: 999, signups: 99, applications: 9)
    FunnelSnapshot.create!(date: 1.day.ago.to_date, visitors: 100, signups: 10, applications: 5)

    totals = FunnelSnapshot.totals_for(7)
    assert_equal 100, totals[:visitors]
    assert_equal 10, totals[:signups]
    assert_equal 5, totals[:applications]
  end

  test "totals_for returns nil visitors when any row has nil visitors" do
    FunnelSnapshot.create!(date: 2.days.ago.to_date, visitors: 100, signups: 10, applications: 5)
    FunnelSnapshot.create!(date: 1.day.ago.to_date, visitors: nil, signups: 20, applications: 10)

    totals = FunnelSnapshot.totals_for(7)
    assert_nil totals[:visitors]
    assert_equal 30, totals[:signups]
    assert_equal 15, totals[:applications]
  end

  test "totals_for on empty table returns nil visitors and zero counts" do
    totals = FunnelSnapshot.totals_for(30)
    assert_nil totals[:visitors]
    assert_equal 0, totals[:signups]
    assert_equal 0, totals[:applications]
  end

  test "totals_for with 1 day range includes yesterday and today" do
    FunnelSnapshot.create!(date: 1.day.ago.to_date, visitors: 500, signups: 50, applications: 25)
    FunnelSnapshot.create!(date: Date.current, visitors: 100, signups: 10, applications: 5)

    totals = FunnelSnapshot.totals_for(1)
    assert_equal 600, totals[:visitors]
    assert_equal 60, totals[:signups]
    assert_equal 30, totals[:applications]
  end

  test "for_range scope returns correct records" do
    old = FunnelSnapshot.create!(date: 15.days.ago.to_date, visitors: 1, signups: 1, applications: 1)
    recent = FunnelSnapshot.create!(date: 3.days.ago.to_date, visitors: 2, signups: 2, applications: 2)

    assert_includes FunnelSnapshot.for_range(7), recent
    assert_not_includes FunnelSnapshot.for_range(7), old
    assert_includes FunnelSnapshot.for_range(30), old
  end

  # ─── Validations ───────────────────────────────────────────

  test "rejects duplicate dates" do
    FunnelSnapshot.create!(date: Date.current, visitors: 100, signups: 10, applications: 5)
    duplicate = FunnelSnapshot.new(date: Date.current, visitors: 200, signups: 20, applications: 10)
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:date], "has already been taken"
  end

  test "rejects negative signups" do
    snapshot = FunnelSnapshot.new(date: Date.current, visitors: 100, signups: -1, applications: 5)
    assert_not snapshot.valid?
    assert_includes snapshot.errors[:signups], "must be greater than or equal to 0"
  end

  test "rejects negative applications" do
    snapshot = FunnelSnapshot.new(date: Date.current, visitors: 100, signups: 10, applications: -1)
    assert_not snapshot.valid?
    assert_includes snapshot.errors[:applications], "must be greater than or equal to 0"
  end
end
