# frozen_string_literal: true

require "json"
require "fileutils"

# TestRunReporter — always-on Minitest reporter for test run telemetry.
#
# Provides:
#   - Per-file and per-test timing (wall clock, aggregated via DRb from all workers)
#   - Progress indicator every 5 seconds (interspersed with dots, greppable)
#   - Summary table on completion (box-drawing, modeled on EvalCostTracker)
#   - JSON summary saved to log/test_runs/{run_id}.json with latest.json symlink
#   - Comparison against previous run (flags >10% regression)
#   - Historical trend table (last 5 runs)
#
# Registered as a Minitest reporter via plugin hook in test_helper.rb.
# Results from parallel workers flow back via DRb — record() must only
# store primitives (strings, floats, integers). Never hold Minitest::Result
# references — they're not DRb-serializable.
class TestRunReporter < Minitest::AbstractReporter
  PROGRESS_INTERVAL = 5 # seconds between progress lines
  SLOWEST_COUNT = 5     # top N slowest files/tests to show
  TREND_COUNT = 5       # number of historical runs to compare

  def initialize
    super
    @file_times = Hash.new(0.0)
    @file_counts = Hash.new(0)
    @test_times = []  # [{name:, file:, time:}]
    @pass = 0
    @fail = 0
    @error = 0
    @skip = 0
    @total = 0
    @failures = []    # [{name:, file:, message:}]
    @start_time = nil
    @estimated_total = nil
    @last_progress_at = nil
  end

  def start
    @start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    @last_progress_at = @start_time

    # Count total tests from loaded runnables (all files loaded before start() fires)
    @estimated_total = begin
      Minitest::Runnable.runnables.sum { |r| r.runnable_methods.size }
    rescue
      nil
    end
  end

  def record(result)
    # CRITICAL: extract ONLY primitives for DRb safety.
    # Never hold a reference to the result object.
    name = result.name.to_s
    time = result.time.to_f
    file = normalize_path(result.source_location&.first)
    passed = result.passed?
    skipped = result.skipped?
    failure_msg = result.failure&.message&.to_s&.slice(0, 200) unless passed || skipped

    synchronize do
      @total += 1

      if skipped
        @skip += 1
      elsif passed
        @pass += 1
      elsif result.failure.is_a?(Minitest::UnexpectedError)
        @error += 1
        @failures << { name: name, file: file, message: failure_msg }
      else
        @fail += 1
        @failures << { name: name, file: file, message: failure_msg }
      end

      if file
        @file_times[file] += time
        @file_counts[file] += 1
      end

      @test_times << { name: name, file: file, time: time }

      # Progress line (time-gated)
      now = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      if now - @last_progress_at >= PROGRESS_INTERVAL
        @last_progress_at = now
        print_progress(now)
      end
    end
  end

  def report
    return unless @start_time

    elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - @start_time

    # Aggregate memory data from TestDiagnostics (explicit call — no at_exit ordering issues)
    peak_memory = nil
    peak_test = nil
    if defined?(TestDiagnostics) && TestDiagnostics.respond_to?(:aggregate_memory_partials)
      mem_data = TestDiagnostics.aggregate_memory_partials
      if mem_data
        peak_memory = mem_data[:peak_rss_mb]
        peak_test = mem_data[:peak_test]
      end
    end

    workers = ENV.fetch("PARALLEL_WORKERS", 16).to_i
    throughput = @total > 0 ? (@total / elapsed).round(1) : 0

    # Load previous run for comparison
    previous = load_previous_run
    delta_pct = nil
    delta_label = nil
    if previous && previous["duration"]
      delta_pct = ((elapsed - previous["duration"]) / previous["duration"] * 100).round(1)
      delta_label = if delta_pct > 0
        "+#{delta_pct}% (#{format_duration(elapsed - previous["duration"])} slower)"
      elsif delta_pct < 0
        "#{delta_pct}% (#{format_duration(previous["duration"] - elapsed)} faster)"
      else
        "same"
      end
    end

    # Slowest files and tests
    slowest_files = synchronize { @file_times.sort_by { |_, v| -v }.first(SLOWEST_COUNT) }
    slowest_tests = synchronize { @test_times.sort_by { |t| -t[:time] }.first(SLOWEST_COUNT) }

    print_summary_table(elapsed, workers, throughput, peak_memory, peak_test, delta_label, slowest_files, slowest_tests)

    # Save JSON summary
    save_json_summary(elapsed, workers, throughput, peak_memory, peak_test, slowest_files, slowest_tests)

    # Print trend table (last N runs)
    print_trend_table
  end

  def passed?
    @fail == 0 && @error == 0
  end

  private

  def print_progress(now)
    elapsed = now - @start_time
    time_str = Time.now.strftime("%H:%M:%S")
    total_str = @estimated_total ? "#{@total}/#{@estimated_total}" : "#{@total}/?"
    pct = @estimated_total && @estimated_total > 0 ? " (#{(@total * 100 / @estimated_total)}%)" : ""
    fail_count = @fail + @error

    remaining = ""
    if @estimated_total && @estimated_total > 0 && @total > 0
      rate = @total / elapsed
      left = (@estimated_total - @total) / rate
      remaining = " | ~#{format_duration(left)} remaining"
    end

    $stdout.puts "[#{time_str}] #{total_str} tests#{pct} | #{fail_count} failures | #{format_duration(elapsed)} elapsed#{remaining}"
    $stdout.flush
  end

  def print_summary_table(elapsed, workers, throughput, peak_memory, peak_test, delta_label, slowest_files, slowest_tests)
    puts ""
    puts "┌───────────────────────────────────────────────────────────┐"
    puts "│  TEST RUN SUMMARY                                         │"
    puts "├──────────────┬────────┬───────────────────────────────────┤"
    puts "│ Total tests  │ %6s │ pass %-5d fail %-4d err %-3d skip %d│" % [
      number_with_commas(@total), @pass, @fail, @error, @skip
    ]
    puts "│ Duration     │ %6s │ wall clock                        │" % format_duration(elapsed)
    puts "│ Throughput   │ %5s/s │ tests per second                  │" % throughput
    puts "│ Workers      │ %6d │ parallel                          │" % workers

    if peak_memory
      puts "│ Peak memory  │ %5s  │ %-35s│" % [
        "%.1f GB" % (peak_memory / 1024.0),
        peak_test ? "worker peak: #{peak_test}" : "across all workers"
      ]
    else
      puts "│ Peak memory  │   N/A  │ no sampling data                    │"
    end

    if delta_label
      puts "│ vs previous  │        │ %-35s│" % delta_label
    end

    # Slowest files
    if slowest_files.any?
      puts "├──────────────┴────────┴───────────────────────────────────┤"
      puts "│  SLOWEST FILES (top #{SLOWEST_COUNT})                                    │"
      puts "├────────────────────────────────────────────┬───────┬───────┤"
      slowest_files.each do |file, time|
        short_file = file.sub(%r{^test/}, "").truncate(42, omission: "…")
        count = @file_counts[file] || 0
        puts "│ %-42s │ %5d │ %5s │" % [short_file, count, format_duration(time)]
      end
    end

    # Slowest tests
    if slowest_tests.any?
      puts "├────────────────────────────────────────────┴───────┴───────┤"
      puts "│  SLOWEST TESTS (top #{SLOWEST_COUNT})                                    │"
      puts "├───────────────────────────────────────────────────┬───────┤"
      slowest_tests.each do |t|
        short_name = t[:name].truncate(49, omission: "…")
        puts "│ %-49s │ %5s │" % [short_name, format_duration(t[:time])]
      end
    end

    puts "└───────────────────────────────────────────────────┴───────┘"
    puts ""

    # Print failures summary if any
    if @failures.any?
      puts "FAILURES:"
      @failures.each do |f|
        puts "  #{f[:file]}: #{f[:name]}"
        puts "    #{f[:message]}" if f[:message]
      end
      puts ""
    end
  end

  def save_json_summary(elapsed, workers, throughput, peak_memory, peak_test, slowest_files, slowest_tests)
    dir = ENV.fetch("TEST_RUN_TELEMETRY_DIR", "log/test_runs")
    run_id = ENV.fetch("TEST_RUN_ID", Time.now.strftime("%Y%m%d_%H%M%S"))

    FileUtils.mkdir_p(dir)

    data = {
      run_id: run_id,
      timestamp: Time.now.iso8601,
      duration: elapsed.round(2),
      total: @total,
      pass: @pass,
      fail: @fail,
      error: @error,
      skip: @skip,
      throughput: throughput,
      workers: workers,
      estimated_total: @estimated_total,
      peak_memory_mb: peak_memory&.round(1),
      peak_memory_test: peak_test,
      slowest_files: slowest_files.map { |f, t| { file: f, time: t.round(3), count: @file_counts[f] } },
      slowest_tests: slowest_tests.first(10).map { |t| { name: t[:name], file: t[:file], time: t[:time].round(3) } },
      failures: @failures,
      all_file_times: synchronize { @file_times.sort_by { |_, v| -v }.to_h }
    }

    path = File.join(dir, "#{run_id}.json")
    File.write(path, JSON.pretty_generate(data))

    # Symlink latest.json
    latest = File.join(dir, "latest.json")
    FileUtils.rm_f(latest)
    FileUtils.ln_sf(File.basename(path), latest)
  rescue Errno::EACCES, Errno::ENOENT, Errno::EROFS => e
    $stderr.puts "TestRunReporter: could not save JSON summary: #{e.message}"
  end

  def load_previous_run
    dir = ENV.fetch("TEST_RUN_TELEMETRY_DIR", "log/test_runs")
    latest = File.join(dir, "latest.json")
    return nil unless File.exist?(latest)

    # latest.json points to the most recent completed run.
    # Since we call this BEFORE save_json_summary writes the current run,
    # latest.json still points to the previous run.
    JSON.parse(File.read(latest))
  rescue JSON::ParserError, Errno::ENOENT
    nil
  end

  def print_trend_table
    dir = ENV.fetch("TEST_RUN_TELEMETRY_DIR", "log/test_runs")
    runs = Dir.glob(File.join(dir, "*.json"))
      .reject { |f| File.basename(f) == "latest.json" }
      .sort
      .last(TREND_COUNT)
      .map { |f| JSON.parse(File.read(f)) rescue nil }
      .compact

    return if runs.size < 2

    puts "RECENT RUNS (last #{runs.size}):"
    puts "  %-20s │ %6s │ %6s │ %6s/s" % ["Run ID", "Tests", "Time", "Thru"]
    puts "  " + "─" * 50
    runs.each do |r|
      puts "  %-20s │ %6d │ %6s │ %6s/s" % [
        r["run_id"].to_s.slice(0, 20),
        r["total"] || 0,
        format_duration(r["duration"] || 0),
        r["throughput"] || "?"
      ]
    end
    puts ""
  end

  def normalize_path(path)
    return nil unless path
    path.sub(%r{^.*/(?=test/)}, "")
  end

  def format_duration(seconds)
    seconds = seconds.to_f
    if seconds >= 60
      "%dm%02ds" % [seconds / 60, seconds % 60]
    else
      "%.1fs" % seconds
    end
  end

  def number_with_commas(n)
    n.to_s.reverse.gsub(/(\d{3})(?=\d)/, '\\1,').reverse
  end
end
