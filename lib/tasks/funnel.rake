namespace :funnel do
  desc "Backfill funnel snapshots from PostHog + DB (default: 90 days)"
  task :backfill, [:days] => :environment do |_t, args|
    days = (args[:days] || 90).to_i
    log_path = Rails.root.join("log/funnel_backfill.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ FUNNEL BACKFILL"
      log.call "  Log file: #{log_path}"
      log.call "  Days: #{days}"
      log.call "═" * 60

      FunnelSnapshotService.new.backfill(days: days, logger: log)

      duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ FUNNEL BACKFILL COMPLETE (#{duration}s)"
      log.call "  Total snapshots: #{FunnelSnapshot.count}"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
