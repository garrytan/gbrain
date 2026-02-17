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

  test "zombie on multiple queues still counts as one strike" do
    @watchdog.stubs(:ready_count_for).with("high").returns(3)
    @watchdog.stubs(:ready_count_for).with("default").returns(5)
    @watchdog.stubs(:claimed_count_for).returns(0)
    @watchdog.stubs(:last_completed_at).returns(10.minutes.ago)

    @watchdog.send(:check_health)
    assert_equal 1, @watchdog.strikes
  end
end
