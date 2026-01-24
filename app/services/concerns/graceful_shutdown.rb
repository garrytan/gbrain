module GracefulShutdown
  KILL_DIR = Rails.root.join("tmp")

  # Override in including class to set job-specific kill file
  # e.g., def kill_file_name; "ocr"; end
  def kill_file_name
    self.class.name.underscore.gsub("/", "_")
  end

  def kill_file_path
    KILL_DIR.join(".kill.#{kill_file_name}")
  end

  # Also check for global .kill file (stops all jobs)
  def global_kill_file_path
    KILL_DIR.join(".kill")
  end

  def should_stop?
    if File.exist?(kill_file_path) || File.exist?(global_kill_file_path)
      @kill_requested = true
      true
    else
      false
    end
  end

  def cleanup_kill_file
    File.delete(kill_file_path) if File.exist?(kill_file_path)
    File.delete(global_kill_file_path) if File.exist?(global_kill_file_path)
  end

  def log_shutdown(log_method = :puts)
    msg = "[SHUTDOWN] Kill file detected, finishing current item and exiting gracefully..."
    if log_method.is_a?(Proc)
      log_method.call(msg)
    else
      puts msg
    end
  end

  # Call this at the end of a task that was killed
  def report_shutdown(processed:, remaining:, log_method: :puts)
    msg = "[SHUTDOWN] Stopped gracefully. Processed: #{processed}, Remaining: #{remaining}. Run again to continue."
    if log_method.is_a?(Proc)
      log_method.call(msg)
    else
      puts msg
    end
    cleanup_kill_file
  end

  def kill_file_instructions
    "To stop: touch #{kill_file_path.relative_path_from(Rails.root)} (or tmp/.kill for all jobs)"
  end
end
