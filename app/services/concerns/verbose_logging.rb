# Thread-safe verbose logging concern for services
#
# Usage:
#   class MyService
#     include VerboseLogging
#
#     def process
#       log "[MyService].process - starting"
#       indent do
#         log "[MyService].process - step 1"
#       end
#     end
#   end
#
# Output:
#   [MyService].process - starting
#     [MyService].process - step 1
#
# File logging (for jobs):
#   setup_file_logging(Rails.root.join("log/parallel_io/post_123.log"))
#   # ... processing ...
#   teardown_file_logging
#
module VerboseLogging
  extend ActiveSupport::Concern

  included do
    class_attribute :verbose_logging, default: false
  end

  # Thread-safe indent level using Thread.current
  # (SolidQueue runs concurrent jobs in separate threads)
  def log_indent_level
    Thread.current[:verbose_log_indent] ||= 0
  end

  def log_indent_level=(value)
    Thread.current[:verbose_log_indent] = value
  end

  # Thread-safe file handle using Thread.current
  def verbose_log_file
    Thread.current[:verbose_log_file]
  end

  def verbose_log_file=(file)
    Thread.current[:verbose_log_file] = file
  end

  # Set up file logging for this instance
  # Creates parent directories if needed, opens file with auto-flush
  def setup_file_logging(path)
    FileUtils.mkdir_p(File.dirname(path))
    self.verbose_log_file = File.open(path, 'w')
    verbose_log_file.sync = true
    verbose_log_file.puts "=" * 60
    verbose_log_file.puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] Log started"
    verbose_log_file.puts "=" * 60
  end

  # Close file logging
  def teardown_file_logging
    verbose_log_file&.puts "=" * 60
    verbose_log_file&.puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] Log ended"
    verbose_log_file&.puts "=" * 60
    verbose_log_file&.close
    self.verbose_log_file = nil
  end

  # Get the path to the current log file
  def log_file_path
    verbose_log_file&.path
  end

  # Log a message to stdout, Rails.logger, and optionally to file
  # Only outputs if verbose_logging is enabled
  def log(message)
    return unless verbose_logging

    timestamp = Time.current.strftime("%H:%M:%S")
    indent_str = "  " * log_indent_level
    formatted = "#{indent_str}#{message}"
    formatted_with_time = "[#{timestamp}] #{formatted}"

    puts formatted

    # Write to file if set up (skip Rails.logger — it broadcasts to stdout and causes double output)
    verbose_log_file&.puts(formatted_with_time)
  end

  # Indent nested operations
  # Usage:
  #   log "Starting outer operation"
  #   indent do
  #     log "Inner operation" # Will be indented
  #   end
  def indent
    self.log_indent_level += 1
    yield
  ensure
    self.log_indent_level -= 1
  end

  # Enable verbose logging for this instance
  def enable_verbose_logging!
    self.verbose_logging = true
  end

  # Disable verbose logging for this instance
  def disable_verbose_logging!
    self.verbose_logging = false
  end

  # Log with a specific indent level (useful for callbacks)
  def log_at_level(level, message)
    return unless verbose_logging

    timestamp = Time.current.strftime("%H:%M:%S")
    indent_str = "  " * level
    formatted = "#{indent_str}#{message}"
    formatted_with_time = "[#{timestamp}] #{formatted}"

    puts formatted
    verbose_log_file&.puts(formatted_with_time)
  end

  # Reset indent level (useful at start of new operation)
  def reset_log_indent!
    self.log_indent_level = 0
  end
end
