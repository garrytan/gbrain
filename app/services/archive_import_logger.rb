# Centralized logging and progress tracking for Twitter archive import
class ArchiveImportLogger
  LOG_DIR = Rails.root.join("log/twitter_archive")
  PROGRESS_FILE = LOG_DIR.join("progress.json")

  def initialize(stage_name)
    @stage_name = stage_name
    @log_file = LOG_DIR.join("#{stage_name}.log")
    FileUtils.mkdir_p(LOG_DIR)
    @start_time = Time.current
  end

  def log(message)
    timestamp = Time.current.strftime("%Y-%m-%d %H:%M:%S")
    line = "[#{timestamp}] #{message}"

    # Write to file
    File.open(@log_file, "a") { |f| f.puts(line) }

    # Also print to console
    puts line
    $stdout.flush
  end

  def log_start(total_count)
    log "=" * 60
    log "STAGE: #{@stage_name}"
    log "Started: #{@start_time}"
    log "Total items: #{total_count}"
    log "=" * 60

    update_progress(status: "running", started_at: @start_time.iso8601, total: total_count, processed: 0)
  end

  def log_progress(current, total, message = nil)
    pct = ((current.to_f / total) * 100).round(1)
    elapsed = Time.current - @start_time
    rate = current > 0 ? (elapsed / current) : 0
    eta = rate > 0 ? ((total - current) * rate) : 0

    log "[#{current}/#{total}] (#{pct}%) ETA: #{format_duration(eta)} - #{message}"

    # Update progress file every 10 items
    if current % 10 == 0
      update_progress(processed: current, last_update: Time.current.iso8601)
    end
  end

  def log_complete(stats)
    elapsed = Time.current - @start_time
    log "=" * 60
    log "COMPLETE: #{@stage_name}"
    log "Duration: #{format_duration(elapsed)}"
    log "Stats: #{stats.inspect}"
    log "=" * 60

    update_progress(status: "complete", completed_at: Time.current.iso8601, stats: stats, duration_seconds: elapsed.to_i)
  end

  def log_error(message, error = nil)
    log "ERROR: #{message}"
    log "  Exception: #{error.class}: #{error.message}" if error
    log "  Backtrace: #{error.backtrace.first(5).join("\n    ")}" if error&.backtrace
  end

  private

  def update_progress(updates)
    progress = load_progress
    progress[@stage_name] ||= {}
    progress[@stage_name].merge!(updates.transform_keys(&:to_s))
    progress["last_updated"] = Time.current.iso8601

    File.write(PROGRESS_FILE, JSON.pretty_generate(progress))
  end

  def load_progress
    return {} unless File.exist?(PROGRESS_FILE)
    JSON.parse(File.read(PROGRESS_FILE))
  rescue JSON::ParserError
    {}
  end

  def format_duration(seconds)
    return "0s" if seconds <= 0

    hours = (seconds / 3600).to_i
    minutes = ((seconds % 3600) / 60).to_i
    secs = (seconds % 60).to_i

    parts = []
    parts << "#{hours}h" if hours > 0
    parts << "#{minutes}m" if minutes > 0
    parts << "#{secs}s" if secs > 0 || parts.empty?
    parts.join(" ")
  end
end
