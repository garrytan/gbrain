namespace :election_data do
  desc "Sync election data from external APIs (Vote Smart, CA SOS, SF Elections)"
  task sync: :environment do
    include GracefulShutdown

    log_path = Rails.root.join("log/election_sync.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    def kill_file_name; "election_sync"; end

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ ELECTION DATA SYNC"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.election_sync"
      log.call "═" * 60

      mode = ENV["SYNC_MODE"]&.to_sym
      election = Election.upcoming.first

      log.call ""
      log.call "  Election: #{election&.name || 'none'}"
      log.call "  Mode override: #{mode || 'auto-detect'}"
      log.call ""

      service = ElectionSyncService.new(mode: mode, election: election, logger: log)
      stats = service.run

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ ELECTION DATA SYNC COMPLETE (#{total_duration}s)"
      log.call "  Stats: #{stats.inspect}"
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
