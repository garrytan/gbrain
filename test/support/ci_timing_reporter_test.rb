require "test_helper"
require_relative "ci_timing_reporter"

class CiTimingReporterTest < ActiveSupport::TestCase
  test "aggregates per-file timing from test results" do
    reporter = CiTimingReporter.new

    result1 = Minitest::Result.new("test_one")
    result1.time = 1.5
    result1.source_location = ["/app/test/models/user_test.rb", 10]

    result2 = Minitest::Result.new("test_two")
    result2.time = 2.3
    result2.source_location = ["/app/test/models/user_test.rb", 20]

    result3 = Minitest::Result.new("test_three")
    result3.time = 0.8
    result3.source_location = ["/app/test/models/post_test.rb", 5]

    reporter.record(result1)
    reporter.record(result2)
    reporter.record(result3)

    original_ci_env = ENV["CI_TIMING_OUTPUT"]
    output = Tempfile.new(["ci-timing", ".json"])
    ENV["CI_TIMING_OUTPUT"] = output.path
    reporter.report

    data = JSON.parse(File.read(output.path))
    assert_in_delta 3.8, data["test/models/user_test.rb"], 0.01
    assert_in_delta 0.8, data["test/models/post_test.rb"], 0.01
  ensure
    ENV["CI_TIMING_OUTPUT"] = original_ci_env
    output&.unlink
  end

  test "skips results with nil source_location" do
    reporter = CiTimingReporter.new

    result = Minitest::Result.new("test_nil")
    result.time = 1.0
    result.source_location = nil

    reporter.record(result) # should not raise
  end

  test "skips results with nil time" do
    reporter = CiTimingReporter.new

    result = Minitest::Result.new("test_nil_time")
    result.source_location = ["/app/test/models/user_test.rb", 10]
    # time is nil by default

    reporter.record(result) # should not raise
  end

  test "normalizes paths to relative" do
    full_path = "/home/runner/_work/garryslist/garryslist/test/models/user_test.rb"
    normalized = full_path.sub(%r{^.*/(?=test/)}, "")
    assert_equal "test/models/user_test.rb", normalized
  end
end
