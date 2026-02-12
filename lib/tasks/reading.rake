namespace :reading do
  desc "Sync reading behavior to channel preferences (daily cron)"
  task sync_channel_preferences: :environment do
    log_file = Rails.root.join("log/reading_sync.log")
    file = File.open(log_file, "w")
    file.sync = true

    logger = Logger.new(file)
    original_stdout = $stdout

    puts "Reading channel sync starting. Log: #{log_file}"

    begin
      service = ReadingChannelSyncService.new
      results = service.sync_all

      msg = "Reading sync complete: #{results[:created]} created, #{results[:updated]} updated, #{results[:skipped]} skipped (#{results[:users_processed]} users)"
      puts msg
      logger.info(msg)
    rescue => e
      error_msg = "Reading sync FAILED: #{e.class}: #{e.message}\n#{e.backtrace.first(5).join("\n")}"
      puts error_msg
      logger.error(error_msg)
      raise
    ensure
      file.close
    end
  end
end
