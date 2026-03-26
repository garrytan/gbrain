# frozen_string_literal: true

require "json"
require "fileutils"

# TestDiagnostics — per-worker memory sampling for test runs.
#
# Each parallel worker spawns a background thread that samples RSS every 10 seconds.
# Samples are written as JSONL to /tmp/.test_memory_partials/mem_{pid}.jsonl.
# The parent process aggregates all partials via aggregate_memory_partials.
#
# Crash diagnostics (pg_stat_activity, process tree, memory snapshot) live in
# bin/test-lane (bash), not here — SIGKILL bypasses Ruby's at_exit hooks.
#
# Usage:
#   # In parallelize_setup (runs POST-fork, so thread survives):
#   TestDiagnostics.start_memory_sampling(worker)
#
#   # In TestRunReporter#report:
#   mem_data = TestDiagnostics.aggregate_memory_partials
#   # => { peak_rss_mb: 245.5, peak_test: "UserTest#test_login", per_worker: {...} }
#
module TestDiagnostics
  PARTIALS_DIR = File.join(Dir.tmpdir, ".test_memory_partials")
  SAMPLE_INTERVAL = 10 # seconds

  module_function

  # Track current test name for memory attribution.
  # Called from TestRunReporter via thread-local, or set via test hooks.
  def current_test_name
    Thread.current[:test_diagnostics_current_test]
  end

  def current_test_name=(name)
    Thread.current[:test_diagnostics_current_test] = name
  end

  # Start background memory sampling thread for this worker.
  # Must be called POST-fork (in parallelize_setup) — threads don't survive fork.
  def start_memory_sampling(worker_id)
    FileUtils.mkdir_p(PARTIALS_DIR)
    pid = Process.pid
    path = File.join(PARTIALS_DIR, "mem_#{pid}.jsonl")

    Thread.new do
      Thread.current.name = "mem_sampler_#{worker_id}"
      loop do
        sleep SAMPLE_INTERVAL
        rss_kb = sample_rss(pid)
        next unless rss_kb

        line = JSON.generate({
          pid: pid,
          worker: worker_id,
          rss_kb: rss_kb,
          test: current_test_name,
          ts: Time.now.to_i
        })
        File.open(path, "a") { |f| f.puts(line) }
      rescue => e
        # Non-fatal — gap in samples, peak still calculated from available data.
        # Don't spam stderr; just continue sampling.
        next
      end
    end
  end

  # Read all partial files and compute peak RSS per worker + overall.
  # Returns nil if no partials exist.
  def aggregate_memory_partials
    return nil unless Dir.exist?(PARTIALS_DIR)

    per_worker = Hash.new { |h, k| h[k] = { peak_rss_kb: 0, peak_test: nil } }

    Dir.glob(File.join(PARTIALS_DIR, "mem_*.jsonl")).each do |path|
      File.foreach(path) do |line|
        sample = JSON.parse(line.strip, symbolize_names: true)
        worker = sample[:worker]
        rss_kb = sample[:rss_kb].to_i

        if rss_kb > per_worker[worker][:peak_rss_kb]
          per_worker[worker][:peak_rss_kb] = rss_kb
          per_worker[worker][:peak_test] = sample[:test]
        end
      rescue JSON::ParserError
        # Corrupted line (killed mid-write) — skip this line, continue with rest
        next
      end
    end

    return nil if per_worker.empty?

    overall_peak = per_worker.max_by { |_, v| v[:peak_rss_kb] }
    {
      peak_rss_mb: overall_peak[1][:peak_rss_kb] / 1024.0,
      peak_test: overall_peak[1][:peak_test],
      peak_worker: overall_peak[0],
      per_worker: per_worker.transform_values { |v|
        { peak_rss_mb: (v[:peak_rss_kb] / 1024.0).round(1), peak_test: v[:peak_test] }
      }
    }
  end

  # Sample RSS of a given PID via ps. Returns kilobytes or nil.
  def sample_rss(pid)
    output = `ps -o rss= -p #{pid} 2>/dev/null`.strip
    return nil if output.empty?
    output.to_i
  end

  private_class_method :sample_rss
end
