require "test_helper"

class SolidQueueWatchdogTest < ActiveSupport::TestCase
  setup do
    @watchdog = SolidQueueWatchdog.new(polled_queues: %w[realtime default])
  end

  test "initializes with zero strikes" do
    assert_equal 0, @watchdog.strikes
  end

  test "no strikes when queues are empty" do
    @watchdog.stubs(:ready_count_for).returns(0)

    @watchdog.send(:check_health)
    assert_equal 0, @watchdog.strikes
  end

  test "no strikes when jobs are claimed (workers busy)" do
    @watchdog.stubs(:ready_count_for).with("realtime").returns(5)
    @watchdog.stubs(:ready_count_for).with("default").returns(0)
    @watchdog.stubs(:claimed_count_for).with("realtime").returns(2)

    @watchdog.send(:check_health)
    assert_equal 0, @watchdog.strikes
  end

  test "increments strikes when zombie detected" do
    @watchdog.stubs(:ready_count_for).with("realtime").returns(3)
    @watchdog.stubs(:ready_count_for).with("default").returns(0)
    @watchdog.stubs(:claimed_count_for).with("realtime").returns(0)
    @watchdog.stubs(:last_completed_at).with("realtime").returns(10.minutes.ago)

    @watchdog.send(:check_health)
    assert_equal 1, @watchdog.strikes
  end

  test "no strikes when last completed is recent" do
    @watchdog.stubs(:ready_count_for).with("realtime").returns(3)
    @watchdog.stubs(:ready_count_for).with("default").returns(0)
    @watchdog.stubs(:claimed_count_for).with("realtime").returns(0)
    @watchdog.stubs(:last_completed_at).with("realtime").returns(2.minutes.ago)

    @watchdog.send(:check_health)
    assert_equal 0, @watchdog.strikes
  end

  test "resets strikes when health restores" do
    @watchdog.instance_variable_set(:@strikes, 2)
    @watchdog.stubs(:ready_count_for).returns(0)

    @watchdog.send(:check_health)
    assert_equal 0, @watchdog.strikes
  end

  test "triggers restart after 3 strikes" do
    @watchdog.instance_variable_set(:@strikes, 2)

    @watchdog.stubs(:ready_count_for).with("realtime").returns(5)
    @watchdog.stubs(:ready_count_for).with("default").returns(0)
    @watchdog.stubs(:claimed_count_for).with("realtime").returns(0)
    @watchdog.stubs(:last_completed_at).with("realtime").returns(10.minutes.ago)

    Process.expects(:kill).with("TERM", Process.pid).once

    @watchdog.send(:check_health)
    assert_equal 3, @watchdog.strikes
  end

  test "does not increment strikes on DB error" do
    @watchdog.stubs(:ready_count_for).raises(ActiveRecord::ConnectionNotEstablished)

    @watchdog.send(:check_health)
    assert_equal 0, @watchdog.strikes
  end

  # -- Depth metrics reporting --

  test "reports queue depths, priority depths, and buffer to Sentry context" do
    @watchdog.stubs(:ready_count_for).returns(0)

    queue_group = stub(count: { "default" => 5, "realtime" => 2 })
    SolidQueue::ReadyExecution.stubs(:group).with(:queue_name).returns(queue_group)

    priority_relation = stub(
      group: stub(minimum: {}),
      count: { 20 => 3, 50 => 4 }
    )
    SolidQueue::ReadyExecution.stubs(:joins).returns(
      stub(group: stub(count: { 20 => 3, 50 => 4 }, minimum: {}))
    )
    # Re-stub to handle the two different join calls (depth + starvation)
    join_stub = stub
    join_stub.stubs(:group).with("solid_queue_jobs.priority").returns(
      stub(count: { 20 => 3, 50 => 4 }, minimum: {})
    )
    SolidQueue::ReadyExecution.stubs(:joins).with(anything).returns(join_stub)

    ApiUsageLog.stubs(:buffer_depth).returns(42)

    Sentry.expects(:set_context).with("queue_health", {
      depths_by_queue: { "default" => 5, "realtime" => 2 },
      depths_by_priority: { 20 => 3, 50 => 4 },
      api_log_buffer: 42
    })

    @watchdog.send(:check_health)
  end

  test "emits Sentry warning when total queue depth exceeds 1000" do
    @watchdog.stubs(:ready_count_for).returns(0)

    queue_group = stub(count: { "default" => 1200 })
    SolidQueue::ReadyExecution.stubs(:group).with(:queue_name).returns(queue_group)

    join_stub = stub
    join_stub.stubs(:group).with("solid_queue_jobs.priority").returns(
      stub(count: { 50 => 1200 }, minimum: {})
    )
    SolidQueue::ReadyExecution.stubs(:joins).with(anything).returns(join_stub)

    ApiUsageLog.stubs(:buffer_depth).returns(0)

    Sentry.stubs(:set_context)
    Sentry.expects(:capture_message).with(
      "Total queue depth warning: 1200",
      has_entries(level: :warning)
    )

    @watchdog.send(:check_health)
  end

  test "emits Sentry warning when buffer depth exceeds 5000" do
    @watchdog.stubs(:ready_count_for).returns(0)

    queue_group = stub(count: {})
    SolidQueue::ReadyExecution.stubs(:group).with(:queue_name).returns(queue_group)

    join_stub = stub
    join_stub.stubs(:group).with("solid_queue_jobs.priority").returns(
      stub(count: {}, minimum: {})
    )
    SolidQueue::ReadyExecution.stubs(:joins).with(anything).returns(join_stub)

    ApiUsageLog.stubs(:buffer_depth).returns(6000)

    Sentry.stubs(:set_context)
    Sentry.expects(:capture_message).with(
      "API usage log buffer growing: 6000",
      has_entries(level: :warning)
    )

    @watchdog.send(:check_health)
  end

  test "no Sentry warnings when depths are normal" do
    @watchdog.stubs(:ready_count_for).returns(0)

    queue_group = stub(count: { "default" => 10 })
    SolidQueue::ReadyExecution.stubs(:group).with(:queue_name).returns(queue_group)

    join_stub = stub
    join_stub.stubs(:group).with("solid_queue_jobs.priority").returns(
      stub(count: { 50 => 10 }, minimum: {})
    )
    SolidQueue::ReadyExecution.stubs(:joins).with(anything).returns(join_stub)

    ApiUsageLog.stubs(:buffer_depth).returns(100)

    Sentry.stubs(:set_context)
    Sentry.expects(:capture_message).never

    @watchdog.send(:check_health)
  end

  test "zombie on multiple queues still counts as one strike" do
    @watchdog.stubs(:ready_count_for).with("realtime").returns(3)
    @watchdog.stubs(:ready_count_for).with("default").returns(5)
    @watchdog.stubs(:claimed_count_for).returns(0)
    @watchdog.stubs(:last_completed_at).returns(10.minutes.ago)

    @watchdog.send(:check_health)
    assert_equal 1, @watchdog.strikes
  end

  # -- Priority starvation detection --

  test "alerts on priority starvation when User::Waiting exceeds 5s" do
    @watchdog.stubs(:ready_count_for).returns(0)
    @watchdog.stubs(:report_depth_metrics)

    oldest_by_priority = { Priority::User::Waiting => 10.seconds.ago }
    SolidQueue::ReadyExecution.stubs(:joins).returns(
      stub(group: stub(minimum: oldest_by_priority))
    )

    Sentry.expects(:capture_message).with(
      regexp_matches(/Priority starvation: priority 0/),
      has_entries(level: :error)
    )

    @watchdog.send(:check_priority_starvation)
  end

  test "alerts on Admin::Waiting starvation at warning level" do
    @watchdog.stubs(:ready_count_for).returns(0)
    @watchdog.stubs(:report_depth_metrics)

    oldest_by_priority = { Priority::Admin::Waiting => 2.minutes.ago }
    SolidQueue::ReadyExecution.stubs(:joins).returns(
      stub(group: stub(minimum: oldest_by_priority))
    )

    Sentry.expects(:capture_message).with(
      regexp_matches(/Priority starvation: priority 20/),
      has_entries(level: :warning)
    )

    @watchdog.send(:check_priority_starvation)
  end

  test "no alert for Pipeline priority (no SLO)" do
    @watchdog.stubs(:ready_count_for).returns(0)
    @watchdog.stubs(:report_depth_metrics)

    oldest_by_priority = { Priority::Pipeline => 1.hour.ago }
    SolidQueue::ReadyExecution.stubs(:joins).returns(
      stub(group: stub(minimum: oldest_by_priority))
    )

    Sentry.expects(:capture_message).never

    @watchdog.send(:check_priority_starvation)
  end

  test "no alert when jobs are within SLO thresholds" do
    @watchdog.stubs(:ready_count_for).returns(0)
    @watchdog.stubs(:report_depth_metrics)

    oldest_by_priority = {
      Priority::User::Waiting => 2.seconds.ago,
      Priority::User::Async => 1.minute.ago,
      Priority::Admin::Waiting => 30.seconds.ago
    }
    SolidQueue::ReadyExecution.stubs(:joins).returns(
      stub(group: stub(minimum: oldest_by_priority))
    )

    Sentry.expects(:capture_message).never

    @watchdog.send(:check_priority_starvation)
  end

  # -- Critical claimed duration --

  test "alerts when critical queue job claimed longer than 30s" do
    stuck_relation = stub(count: 2)
    SolidQueue::ClaimedExecution.stubs(:joins).returns(
      stub(where: stub(where: stuck_relation))
    )

    Sentry.expects(:capture_message).with(
      regexp_matches(/Critical queue: 2 job\(s\) claimed > 30s/),
      has_entries(level: :error)
    )

    @watchdog.send(:check_critical_claimed_duration)
  end

  test "no alert when no critical jobs are stuck" do
    stuck_relation = stub(count: 0)
    SolidQueue::ClaimedExecution.stubs(:joins).returns(
      stub(where: stub(where: stuck_relation))
    )

    Sentry.expects(:capture_message).never

    @watchdog.send(:check_critical_claimed_duration)
  end
end
