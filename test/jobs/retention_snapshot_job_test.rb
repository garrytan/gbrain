require "test_helper"

class RetentionSnapshotJobTest < ActiveSupport::TestCase
  setup do
    @job = RetentionSnapshotJob.new
    RetentionSnapshot.delete_all
  end

  test "perform_cron computes snapshot for last completed week" do
    monday = Date.current.beginning_of_week(:monday)
    last_week = monday - 1.week

    @job.perform_cron

    assert RetentionSnapshot.exists?(week_start: last_week),
      "Expected snapshot for last week (#{last_week})"
  end

  test "perform_cron recomputes the week before last (late-arriving data)" do
    monday = Date.current.beginning_of_week(:monday)
    two_weeks_ago = monday - 2.weeks

    @job.perform_cron

    assert RetentionSnapshot.exists?(week_start: two_weeks_ago),
      "Expected snapshot for two weeks ago (#{two_weeks_ago})"
  end

  test "perform_cron creates exactly 2 snapshots" do
    @job.perform_cron

    assert_equal 2, RetentionSnapshot.count,
      "Should create snapshots for last week and the week before"
  end

  test "perform_cron upserts existing snapshots without duplicating" do
    monday = Date.current.beginning_of_week(:monday)
    last_week = monday - 1.week
    RetentionSnapshot.create!(week_start: last_week, wau_count: 99, wau_user_ids: [999])

    @job.perform_cron

    assert_equal 1, RetentionSnapshot.where(week_start: last_week).count,
      "Should upsert, not duplicate"
  end
end
