require "test_helper"

class BatchProcessorTest < ActiveSupport::TestCase
  class TestService
    include BatchProcessor
    attr_reader :verbose

    def initialize(verbose: false)
      @verbose = verbose
    end
  end

  setup do
    @service = TestService.new
  end

  # format_duration tests
  test "format_duration returns 0s for zero seconds" do
    assert_equal "0s", @service.format_duration(0)
  end

  test "format_duration returns 0s for negative seconds" do
    assert_equal "0s", @service.format_duration(-5)
  end

  test "format_duration returns 0s for nil" do
    assert_equal "0s", @service.format_duration(nil)
  end

  test "format_duration formats seconds only" do
    assert_equal "45s", @service.format_duration(45)
  end

  test "format_duration formats minutes and seconds" do
    assert_equal "2m 30s", @service.format_duration(150)
  end

  test "format_duration formats hours, minutes, and seconds" do
    assert_equal "1h 30m 45s", @service.format_duration(5445)
  end

  test "format_duration handles exact hours" do
    assert_equal "2h", @service.format_duration(7200)
  end

  test "format_duration handles hours and seconds without minutes" do
    assert_equal "1h 30s", @service.format_duration(3630)
  end

  # calculate_percentage tests
  test "calculate_percentage returns 0 for empty total" do
    assert_equal 0.0, @service.calculate_percentage(0, 0)
  end

  test "calculate_percentage calculates correct percentage" do
    assert_equal 50.0, @service.calculate_percentage(49, 100)
  end

  test "calculate_percentage rounds to one decimal" do
    # (10/30) * 100 = 33.333... rounds to 33.3
    assert_equal 33.3, @service.calculate_percentage(9, 30)
  end

  test "calculate_percentage handles completion" do
    assert_equal 100.0, @service.calculate_percentage(99, 100)
  end

  # calculate_eta tests
  test "calculate_eta returns calculating for index 0" do
    @service.instance_variable_set(:@batch_start_time, Time.current)
    assert_equal "calculating...", @service.calculate_eta(0, 100, Time.current)
  end

  test "calculate_eta calculates remaining time" do
    start_time = 10.seconds.ago
    # After 10 seconds, processed 10 items, 90 remaining
    # Rate = 1 item/second, ETA = 90 seconds
    eta = @service.calculate_eta(9, 100, start_time)
    assert_match(/\d+m \d+s|\d+s/, eta)
  end

  # setup_batch_logging tests
  test "setup_batch_logging sets start time" do
    @service.setup_batch_logging
    assert_not_nil @service.instance_variable_get(:@batch_start_time)
  end

  test "setup_batch_logging creates log file when name provided" do
    @service.setup_batch_logging("test_batch")
    assert_not_nil @service.instance_variable_get(:@batch_log_file)
    @service.teardown_batch_logging

    # Clean up
    FileUtils.rm_f(Rails.root.join("log", "test_batch.log"))
  end

  test "teardown_batch_logging closes log file" do
    @service.setup_batch_logging("test_teardown")
    @service.teardown_batch_logging
    assert_nil @service.instance_variable_get(:@batch_log_file)

    # Clean up
    FileUtils.rm_f(Rails.root.join("log", "test_teardown.log"))
  end
end
