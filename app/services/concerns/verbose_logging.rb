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

  # Log a message to both stdout and Rails.logger
  # Only outputs if verbose_logging is enabled
  def log(message)
    return unless verbose_logging

    indent_str = "  " * log_indent_level
    formatted = "#{indent_str}#{message}"

    puts formatted
    Rails.logger.info(formatted)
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

    indent_str = "  " * level
    formatted = "#{indent_str}#{message}"

    puts formatted
    Rails.logger.info(formatted)
  end

  # Reset indent level (useful at start of new operation)
  def reset_log_indent!
    self.log_indent_level = 0
  end
end
