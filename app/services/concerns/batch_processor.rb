# Shared concern for batch processing services
# Provides progress logging, ETA calculation, and duration formatting
#
# Usage:
#   class MyService
#     include BatchProcessor
#
#     def process_all
#       setup_batch_logging("my_service")
#       items = find_items
#       total = items.count
#
#       items.find_each.with_index do |item, index|
#         process_item(item)
#         log_batch_progress("MyService", index, total)
#       end
#
#       log_batch_complete("MyService", total)
#     end
#   end
module BatchProcessor
  extend ActiveSupport::Concern

  # Format seconds into human-readable duration
  # @param seconds [Numeric] duration in seconds
  # @return [String] formatted duration like "2h 15m 30s" or "45s"
  def format_duration(seconds)
    return "0s" if seconds.nil? || seconds <= 0

    hours = (seconds / 3600).to_i
    minutes = ((seconds % 3600) / 60).to_i
    secs = (seconds % 60).to_i

    parts = []
    parts << "#{hours}h" if hours > 0
    parts << "#{minutes}m" if minutes > 0
    parts << "#{secs}s" if secs > 0 || parts.empty?
    parts.join(" ")
  end

  # Calculate ETA based on progress
  # @param index [Integer] current item index (0-based)
  # @param total [Integer] total items
  # @param start_time [Time] when processing started
  # @return [String] formatted ETA
  def calculate_eta(index, total, start_time)
    return "calculating..." if index <= 0

    elapsed = Time.current - start_time
    rate = (index + 1) / elapsed.to_f
    remaining_items = total - index - 1
    remaining_seconds = remaining_items / rate

    format_duration(remaining_seconds)
  end

  # Calculate percentage complete
  # @param index [Integer] current item index (0-based)
  # @param total [Integer] total items
  # @return [Float] percentage (0.0 to 100.0)
  def calculate_percentage(index, total)
    return 0.0 if total <= 0
    ((index + 1).to_f / total * 100).round(1)
  end

  # Log progress in standard format
  # @param label [String] task name for log prefix
  # @param index [Integer] current index (0-based)
  # @param total [Integer] total items
  # @param extra [String] optional extra info to append
  def log_batch_progress(label, index, total, extra: nil)
    return unless @batch_start_time

    current = index + 1
    pct = calculate_percentage(index, total)
    eta = calculate_eta(index, total, @batch_start_time)

    msg = "[#{label}] [#{current}/#{total}] (#{pct}%) ETA: #{eta}"
    msg += " - #{extra}" if extra.present?

    batch_log(msg)
  end

  # Log completion with elapsed time
  # @param label [String] task name for log prefix
  # @param total [Integer] total items processed
  # @param stats [Hash] optional stats to include
  def log_batch_complete(label, total, stats: nil)
    elapsed = @batch_start_time ? Time.current - @batch_start_time : 0
    msg = "[#{label}] Complete! #{total} items in #{format_duration(elapsed)}"
    msg += " - #{stats.inspect}" if stats.present?

    batch_log(msg)
  end

  # Set up batch processing state
  # @param log_name [String] name for log file (without .log extension)
  # @param log_file [IO] optional existing file handle to use instead of creating new
  def setup_batch_logging(log_name = nil, log_file: nil)
    @batch_start_time = Time.current

    if log_file
      # Use existing file handle (e.g., from service constructor)
      @batch_log_file = log_file
    elsif log_name
      log_dir = Rails.root.join("log")
      FileUtils.mkdir_p(log_dir)
      @batch_log_file = File.open(log_dir.join("#{log_name}.log"), "a")
      @batch_log_file.sync = true
    end
  end

  # Close log file if open
  def teardown_batch_logging
    @batch_log_file&.close
    @batch_log_file = nil
  end

  private

  def batch_log(message)
    timestamp = Time.current.strftime("%Y-%m-%d %H:%M:%S")
    formatted = "[#{timestamp}] #{message}"

    # Output based on instance variable (set by including class)
    if respond_to?(:verbose) ? verbose : true
      puts formatted
      $stdout.flush
    end

    @batch_log_file&.puts(formatted)
    Rails.logger.info(message) if defined?(Rails)
  end
end
