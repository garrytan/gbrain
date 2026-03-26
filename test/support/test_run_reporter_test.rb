# frozen_string_literal: true

require "test_helper"

class TestRunReporterTest < ActiveSupport::TestCase
  setup do
    @reporter = TestRunReporter.new
    @tmp_dir = Dir.mktmpdir("test_run_reporter")
    ENV["TEST_RUN_TELEMETRY_DIR"] = @tmp_dir
    ENV["TEST_RUN_ID"] = "test_#{Time.now.to_i}"
  end

  teardown do
    FileUtils.rm_rf(@tmp_dir)
    ENV.delete("TEST_RUN_TELEMETRY_DIR")
    ENV.delete("TEST_RUN_ID")
  end

  test "start sets estimated total from runnables" do
    @reporter.start
    # Should have counted runnables — at least this test class exists
    assert_not_nil @reporter.instance_variable_get(:@estimated_total)
    assert @reporter.instance_variable_get(:@estimated_total) > 0
  end

  test "record increments pass count for passing result" do
    @reporter.start
    result = mock_result(passed: true)
    @reporter.record(result)

    assert_equal 1, @reporter.instance_variable_get(:@pass)
    assert_equal 1, @reporter.instance_variable_get(:@total)
    assert_equal 0, @reporter.instance_variable_get(:@fail)
  end

  test "record increments fail count for failing result" do
    @reporter.start
    result = mock_result(passed: false, skipped: false, failure_class: Minitest::Assertion)
    @reporter.record(result)

    assert_equal 0, @reporter.instance_variable_get(:@pass)
    assert_equal 1, @reporter.instance_variable_get(:@fail)
  end

  test "record increments error count for unexpected error" do
    @reporter.start
    result = mock_result(passed: false, skipped: false, failure_class: Minitest::UnexpectedError)
    @reporter.record(result)

    assert_equal 1, @reporter.instance_variable_get(:@error)
  end

  test "record increments skip count for skipped result" do
    @reporter.start
    result = mock_result(passed: false, skipped: true)
    @reporter.record(result)

    assert_equal 1, @reporter.instance_variable_get(:@skip)
  end

  test "record tracks per-file timing" do
    @reporter.start
    result = mock_result(passed: true, time: 1.5, file: "test/models/user_test.rb")
    @reporter.record(result)

    file_times = @reporter.instance_variable_get(:@file_times)
    assert file_times.key?("test/models/user_test.rb")
    assert_in_delta 1.5, file_times["test/models/user_test.rb"], 0.01
  end

  test "record tracks per-test timing" do
    @reporter.start
    result = mock_result(passed: true, time: 2.3, name: "test_something_important")
    @reporter.record(result)

    test_times = @reporter.instance_variable_get(:@test_times)
    assert_equal 1, test_times.size
    assert_equal "test_something_important", test_times.first[:name]
    assert_in_delta 2.3, test_times.first[:time], 0.01
  end

  test "record handles nil source_location gracefully" do
    @reporter.start
    result = mock_result(passed: true, file: nil)
    @reporter.record(result)

    assert_equal 1, @reporter.instance_variable_get(:@total)
    file_times = @reporter.instance_variable_get(:@file_times)
    assert_empty file_times
  end

  test "report writes JSON summary file" do
    @reporter.start
    @reporter.record(mock_result(passed: true, time: 0.5))
    @reporter.record(mock_result(passed: true, time: 1.0))

    capture_io { @reporter.report }

    # The reporter writes to {dir}/{run_id}.json — look for it by the known run ID
    run_id = ENV["TEST_RUN_ID"]
    expected_path = File.join(@tmp_dir, "#{run_id}.json")
    assert File.exist?(expected_path), "Expected #{expected_path} to exist. Dir contents: #{Dir.children(@tmp_dir).join(', ')}"

    data = JSON.parse(File.read(expected_path))
    assert_equal 2, data["total"]
    assert_equal 2, data["pass"]
    assert_equal 0, data["fail"]
    assert data["duration"] >= 0
    assert data["throughput"] >= 0
  end

  test "report creates latest.json symlink" do
    @reporter.start
    @reporter.record(mock_result(passed: true))

    capture_io { @reporter.report }

    latest = File.join(@tmp_dir, "latest.json")
    assert File.exist?(latest), "latest.json symlink should exist"
    assert File.symlink?(latest), "latest.json should be a symlink"
  end

  test "report prints summary table" do
    @reporter.start
    3.times { @reporter.record(mock_result(passed: true, time: 0.1)) }
    @reporter.record(mock_result(passed: false, skipped: false, failure_class: Minitest::Assertion, time: 0.2))

    output = capture_io { @reporter.report }.first

    assert_match(/TEST RUN SUMMARY/, output)
    assert_match(/Total tests/, output)
    assert_match(/pass\s+3/, output)
    assert_match(/fail\s+1/, output)
    assert_match(/Duration/, output)
    assert_match(/Throughput/, output)
  end

  test "report compares against previous run" do
    # Create a "previous" run JSON
    prev_data = { run_id: "prev", duration: 10.0, total: 100, pass: 100, fail: 0 }
    prev_path = File.join(@tmp_dir, "prev.json")
    File.write(prev_path, JSON.generate(prev_data))
    FileUtils.ln_sf("prev.json", File.join(@tmp_dir, "latest.json"))

    # Now run current with a different TEST_RUN_ID
    ENV["TEST_RUN_ID"] = "current_run"
    @reporter.start
    @reporter.record(mock_result(passed: true, time: 0.1))

    output = capture_io { @reporter.report }.first

    assert_match(/vs previous/, output)
  end

  test "report handles corrupted previous run JSON gracefully" do
    prev_path = File.join(@tmp_dir, "corrupt.json")
    File.write(prev_path, "NOT VALID JSON {{{")
    FileUtils.ln_sf("corrupt.json", File.join(@tmp_dir, "latest.json"))

    @reporter.start
    @reporter.record(mock_result(passed: true))

    # Should not raise — rescue JSON::ParserError
    output = capture_io { @reporter.report }.first
    assert_match(/TEST RUN SUMMARY/, output)
  end

  test "passed? returns true when no failures" do
    @reporter.start
    @reporter.record(mock_result(passed: true))
    assert @reporter.passed?
  end

  test "passed? returns false when failures exist" do
    @reporter.start
    @reporter.record(mock_result(passed: false, skipped: false, failure_class: Minitest::Assertion))
    refute @reporter.passed?
  end

  test "passed? returns false when errors exist" do
    @reporter.start
    @reporter.record(mock_result(passed: false, skipped: false, failure_class: Minitest::UnexpectedError))
    refute @reporter.passed?
  end

  private

  def mock_result(passed: true, skipped: false, time: 0.1, name: "test_example", file: "test/models/example_test.rb", failure_class: nil)
    result = mock("result")
    result.stubs(:name).returns(name)
    result.stubs(:time).returns(time)
    result.stubs(:source_location).returns(file ? [file, 42] : nil)
    result.stubs(:passed?).returns(passed)
    result.stubs(:skipped?).returns(skipped)

    if !passed && !skipped && failure_class
      failure = mock("failure")
      failure.stubs(:message).returns("Expected true but got false")
      failure.stubs(:is_a?).with(Minitest::UnexpectedError).returns(failure_class == Minitest::UnexpectedError)
      result.stubs(:failure).returns(failure)
    else
      result.stubs(:failure).returns(nil)
    end

    result
  end
end
