# frozen_string_literal: true

require "test_helper"

class TestDiagnosticsTest < ActiveSupport::TestCase
  setup do
    @original_dir = TestDiagnostics::PARTIALS_DIR
    @tmp_dir = Dir.mktmpdir("test_diagnostics")
    # Override PARTIALS_DIR for test isolation
    TestDiagnostics.send(:remove_const, :PARTIALS_DIR) if TestDiagnostics.const_defined?(:PARTIALS_DIR)
    TestDiagnostics.const_set(:PARTIALS_DIR, @tmp_dir)
  end

  teardown do
    FileUtils.rm_rf(@tmp_dir)
    TestDiagnostics.send(:remove_const, :PARTIALS_DIR)
    TestDiagnostics.const_set(:PARTIALS_DIR, @original_dir)
  end

  test "aggregate_memory_partials returns nil when no partials exist" do
    FileUtils.rm_rf(@tmp_dir)
    assert_nil TestDiagnostics.aggregate_memory_partials
  end

  test "aggregate_memory_partials returns nil when directory is empty" do
    assert_nil TestDiagnostics.aggregate_memory_partials
  end

  test "aggregate_memory_partials reads JSONL and computes peak per worker" do
    write_partial("mem_1000.jsonl", [
      { pid: 1000, worker: 0, rss_kb: 100_000, test: "UserTest#test_a", ts: 1000 },
      { pid: 1000, worker: 0, rss_kb: 200_000, test: "UserTest#test_b", ts: 1010 },
      { pid: 1000, worker: 0, rss_kb: 150_000, test: "UserTest#test_c", ts: 1020 }
    ])

    result = TestDiagnostics.aggregate_memory_partials

    assert_not_nil result
    assert_in_delta 200_000 / 1024.0, result[:peak_rss_mb], 0.1
    assert_equal "UserTest#test_b", result[:peak_test]
    assert_equal 0, result[:peak_worker]
  end

  test "aggregate_memory_partials handles multiple workers" do
    write_partial("mem_1000.jsonl", [
      { pid: 1000, worker: 0, rss_kb: 100_000, test: "UserTest#test_a", ts: 1000 }
    ])
    write_partial("mem_2000.jsonl", [
      { pid: 2000, worker: 1, rss_kb: 300_000, test: "PostTest#test_x", ts: 1000 }
    ])

    result = TestDiagnostics.aggregate_memory_partials

    assert_equal 1, result[:peak_worker]
    assert_equal "PostTest#test_x", result[:peak_test]
    assert_in_delta 300_000 / 1024.0, result[:peak_rss_mb], 0.1
    assert_equal 2, result[:per_worker].size
  end

  test "aggregate_memory_partials skips corrupted JSONL lines" do
    # Mix valid and invalid lines
    File.open(File.join(@tmp_dir, "mem_1000.jsonl"), "w") do |f|
      f.puts JSON.generate({ pid: 1000, worker: 0, rss_kb: 100_000, test: "Test#a", ts: 1000 })
      f.puts "NOT VALID JSON {{{corrupted"
      f.puts JSON.generate({ pid: 1000, worker: 0, rss_kb: 200_000, test: "Test#b", ts: 1010 })
    end

    result = TestDiagnostics.aggregate_memory_partials

    assert_not_nil result
    # Should still find the peak from valid lines
    assert_in_delta 200_000 / 1024.0, result[:peak_rss_mb], 0.1
    assert_equal "Test#b", result[:peak_test]
  end

  test "aggregate_memory_partials handles empty lines in JSONL" do
    File.open(File.join(@tmp_dir, "mem_1000.jsonl"), "w") do |f|
      f.puts JSON.generate({ pid: 1000, worker: 0, rss_kb: 100_000, test: "Test#a", ts: 1000 })
      f.puts ""  # empty line
      f.puts JSON.generate({ pid: 1000, worker: 0, rss_kb: 150_000, test: "Test#b", ts: 1010 })
    end

    result = TestDiagnostics.aggregate_memory_partials
    assert_not_nil result
  end

  test "current_test_name is thread-local" do
    TestDiagnostics.current_test_name = "MainThread#test"

    thread_value = nil
    Thread.new {
      thread_value = TestDiagnostics.current_test_name
      TestDiagnostics.current_test_name = "OtherThread#test"
    }.join

    assert_nil thread_value
    assert_equal "MainThread#test", TestDiagnostics.current_test_name
  ensure
    TestDiagnostics.current_test_name = nil
  end

  test "per_worker returns rounded MB values" do
    write_partial("mem_1000.jsonl", [
      { pid: 1000, worker: 0, rss_kb: 123_456, test: "Test#a", ts: 1000 }
    ])

    result = TestDiagnostics.aggregate_memory_partials
    worker_data = result[:per_worker][0]

    assert_equal 120.6, worker_data[:peak_rss_mb]
  end

  private

  def write_partial(filename, samples)
    File.open(File.join(@tmp_dir, filename), "w") do |f|
      samples.each { |s| f.puts JSON.generate(s) }
    end
  end
end
