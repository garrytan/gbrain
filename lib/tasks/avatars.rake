namespace :avatars do
  desc "Scrape avatars from social connections for users without avatars"
  task scrape: :environment do
    log_path = Rails.root.join("log/avatar_scrape.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      task_start = Time.current
      log.call "=" * 60
      log.call "▶ AVATAR SCRAPE"
      log.call "  Log file: #{log_path}"
      log.call "=" * 60

      users = User.avatar_scrapable
      total = users.count
      log.call "  #{total} users to process"

      if total == 0
        log.call "  Nothing to do."
        next
      end

      log.call ""
      log.call "▶ Scraping avatars"
      log.call "-" * 60

      processed = 0
      attached = 0
      failed = 0

      users.find_each do |user|
        processed += 1

        begin
          result = AvatarScraperService.scrape_for_user(user)
          if result
            attached += 1
            status = "✓ attached"
          else
            status = "- skipped (no URL or already attached)"
          end
        rescue => e
          failed += 1
          status = "✗ #{e.class}: #{e.message}"
        end

        if processed <= 10 || processed % 100 == 0 || processed == total
          elapsed = Time.current - task_start
          rate = processed > 0 ? (elapsed / processed) : 0
          remaining = (total - processed) * rate
          eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = ((processed.to_f / total) * 100).round(1)
          log.call "  → [#{processed}/#{total}] (#{pct}%)#{eta} [User:#{user.id}] #{user.display_name.to_s.truncate(40)} #{status}"
        end
      end

      duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "=" * 60
      log.call "✓ AVATAR SCRAPE COMPLETE (#{duration}s)"
      log.call "  Processed: #{processed}, Attached: #{attached}, Failed: #{failed}"
      log.call "=" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
