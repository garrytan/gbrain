require "json"

# Collects per-file wall-clock test durations for CI shard balancing.
# Activated by setting CI_TIMING_OUTPUT to a file path.
#
# Registered as a Minitest reporter via plugin hook in test_helper.rb.
# Results from parallel workers flow back to the parent process via DRb,
# so all timing data is aggregated in a single reporter instance.
class CiTimingReporter < Minitest::AbstractReporter
  def initialize
    super
    @file_times = Hash.new(0.0)
  end

  def record(result)
    file = result.source_location&.first
    return unless file
    return unless result.time

    # Normalize to relative path for cross-machine consistency
    file = file.sub(%r{^.*/(?=test/)}, "")
    synchronize { @file_times[file] += result.time }
  end

  def report
    path = ENV["CI_TIMING_OUTPUT"]
    return unless path

    sorted = synchronize { @file_times.sort_by { |_, v| -v }.to_h }
    File.write(path, JSON.pretty_generate(sorted))
    puts "CI timing: wrote #{sorted.size} file entries to #{path}"
  end
end
