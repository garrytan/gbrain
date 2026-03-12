require "test_helper"

class SolidQueueWatchdogTest < ActiveSupport::TestCase
  setup do
    @watchdog = SolidQueueWatchdog.new(polled_queues: %w[high default])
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
    @watchdog.stubs(:ready_count_for).with("high").returns(5)
    @watchdog.stubs(:ready_count_for).with("default").returns(0)
    @watchdog.stubs(:claimed_count_for).with("high").returns(2)

    @watchdog.send(:check_health)
    assert_equal 0, @watchdog.strikes
  end

  test "increments strikes when zombie detected" do
    @watchdog.stubs(:ready_count_for).with("high").returns(3)
    @watchdog.stubs(:ready_count_for).with("default").returns(0)
    @watchdog.stubs(:claimed_count_for).with("high").returns(0)
    @watchdog.stubs(:last_completed_at).with("high").returns(10.minutes.ago)

    @watchdog.send(:check_health)
    assert_equal 1, @watchdog.strikes
  end

  test "no strikes when last completed is recent" do
    @watchdog.stubs(:ready_count_for).with("high").returns(3)
    @watchdog.stubs(:ready_count_for).with("default").returns(0)
    @watchdog.stubs(:claimed_count_for).with("high").returns(0)
    @watchdog.stubs(:last_completed_at).with("high").returns(2.minutes.ago)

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

    @watchdog.stubs(:ready_count_for).with("high").returns(5)
    @watchdog.stubs(:ready_count_for).with("default").returns(0)
    @watchdog.stubs(:claimed_count_for).with("high").returns(0)
    @watchdog.stubs(:last_completed_at).with("high").returns(10.minutes.ago)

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

  test "reports queue depths and buffer depth to Sentry context" do
    @watchdog.stubs(:ready_count_for).returns(0)
    SolidQueue::ReadyExecution.stubs(:group).returns(
      stub(count: { "default" => 5, "high" => 2 })
    )
    ApiUsageLog.stubs(:buffer_depth).returns(42)

    Sentry.expects(:set_context).with("queue_health", {
      depths_by_queue: { "default" => 5, "high" => 2 },
      api_log_buffer: 42
    })

    @watchdog.send(:check_health)
  end

  test "emits Sentry warning when queue depth exceeds 100" do
    @watchdog.stubs(:ready_count_for).returns(0)
    SolidQueue::ReadyExecution.stubs(:group).returns(
      stub(count: { "default" => 150, "high" => 2 })
    )
    ApiUsageLog.stubs(:buffer_depth).returns(0)

    Sentry.stubs(:set_context)
    Sentry.expects(:capture_message).with(
      "Queue depth warning: default=150",
      has_entries(level: :warning)
    )

    @watchdog.send(:check_health)
  end

  test "emits Sentry warning when buffer depth exceeds 5000" do
    @watchdog.stubs(:ready_count_for).returns(0)
    SolidQueue::ReadyExecution.stubs(:group).returns(
      stub(count: {})
    )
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
    SolidQueue::ReadyExecution.stubs(:group).returns(
      stub(count: { "default" => 10 })
    )
    ApiUsageLog.stubs(:buffer_depth).returns(100)

    Sentry.stubs(:set_context)
    Sentry.expects(:capture_message).never

    @watchdog.send(:check_health)
  end

  test "zombie on multiple queues still counts as one strike" do
    @watchdog.stubs(:ready_count_for).with("high").returns(3)
    @watchdog.stubs(:ready_count_for).with("default").returns(5)
    @watchdog.stubs(:claimed_count_for).returns(0)
    @watchdog.stubs(:last_completed_at).returns(10.minutes.ago)

    @watchdog.send(:check_health)
    assert_equal 1, @watchdog.strikes
  end
end
