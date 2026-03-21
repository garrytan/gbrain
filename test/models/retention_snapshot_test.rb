require "test_helper"

class RetentionSnapshotTest < ActiveSupport::TestCase
  setup do
    RetentionSnapshot.delete_all
  end

  test "validates week_start presence" do
    snapshot = RetentionSnapshot.new(wau_count: 5, wau_user_ids: [1, 2])
    assert_not snapshot.valid?
    assert_includes snapshot.errors[:week_start], "can't be blank"
  end

  test "validates week_start uniqueness" do
    monday = Date.current.beginning_of_week(:monday)
    RetentionSnapshot.create!(week_start: monday, wau_count: 5, wau_user_ids: [1, 2])

    duplicate = RetentionSnapshot.new(week_start: monday, wau_count: 3, wau_user_ids: [3])
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:week_start], "has already been taken"
  end

  test "validates wau_count is non-negative" do
    snapshot = RetentionSnapshot.new(week_start: Date.current, wau_count: -1)
    assert_not snapshot.valid?
    assert_includes snapshot.errors[:wau_count], "must be greater than or equal to 0"
  end

  test "recent scope returns N most recent weeks ordered desc" do
    3.times do |i|
      RetentionSnapshot.create!(
        week_start: (i * 7).days.ago.to_date.beginning_of_week(:monday),
        wau_count: 10 + i,
        wau_user_ids: [i]
      )
    end

    recent = RetentionSnapshot.recent(2)
    assert_equal 2, recent.size
    assert recent.first.week_start > recent.last.week_start
  end
end
