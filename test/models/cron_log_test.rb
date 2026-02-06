# frozen_string_literal: true

require "test_helper"

class CronLogTest < ActiveSupport::TestCase
  test "creates with valid attributes" do
    log = CronLog.create!(task_key: "test-task", started_at: Time.current, status: "running")
    assert log.persisted?
    assert_equal "running", log.status
  end

  test "requires task_key" do
    assert_raises(ActiveRecord::RecordInvalid) do
      CronLog.create!(started_at: Time.current, status: "running")
    end
  end

  test "requires started_at" do
    assert_raises(ActiveRecord::RecordInvalid) do
      CronLog.create!(task_key: "test", status: "running")
    end
  end

  test "validates status inclusion" do
    assert_raises(ActiveRecord::RecordInvalid) do
      CronLog.create!(task_key: "test", started_at: Time.current, status: "invalid")
    end
  end

  test "last_run returns most recent for task" do
    old = CronLog.create!(task_key: "my-task", started_at: 2.hours.ago, status: "success")
    recent = CronLog.create!(task_key: "my-task", started_at: 1.hour.ago, status: "success")
    CronLog.create!(task_key: "other-task", started_at: 30.minutes.ago, status: "success")

    result = CronLog.last_run("my-task")
    assert_equal recent.id, result.id
  end

  test "for_task scopes by task_key" do
    CronLog.create!(task_key: "task-a", started_at: 1.hour.ago, status: "success")
    CronLog.create!(task_key: "task-a", started_at: 30.minutes.ago, status: "success")
    CronLog.create!(task_key: "task-b", started_at: 15.minutes.ago, status: "success")

    assert_equal 2, CronLog.for_task("task-a").count
    assert_equal 1, CronLog.for_task("task-b").count
  end

  test "cleanup_old! removes records older than retention period" do
    old = CronLog.create!(task_key: "test", started_at: 31.days.ago, created_at: 31.days.ago, status: "success")
    recent = CronLog.create!(task_key: "test", started_at: 1.day.ago, status: "success")

    CronLog.cleanup_old!(retention: 30.days)

    assert_not CronLog.exists?(old.id)
    assert CronLog.exists?(recent.id)
  end

  test "recent scope returns 7-day window" do
    old = CronLog.create!(task_key: "test", started_at: 8.days.ago, status: "success")
    recent = CronLog.create!(task_key: "test", started_at: 1.day.ago, status: "success")

    assert_equal [recent.id], CronLog.recent.pluck(:id)
  end
end
