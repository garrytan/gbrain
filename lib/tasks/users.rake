namespace :users do
  desc "Backfill first_name_extracted for all users via Haiku"
  task backfill_first_names: :environment do
    include GracefulShutdown

    log_file = Rails.root.join("log", "first_name_backfill.log")
    file = File.open(log_file, "w")
    file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S')}] #{msg}"
      puts line
      file.puts line
    }

    def kill_file_name = "first_names"

    begin
      users = User.where(first_name_extracted: nil).where.not(name: [nil, ""])
      total = users.count

      log.call "=== First Name Backfill ==="
      log.call "Log: #{log_file}"
      log.call "#{kill_file_instructions}"
      log.call "#{total} users need first name extraction"
      log.call ""

      processed = 0
      users.find_each do |user|
        break if should_stop?

        processed += 1
        pct = (processed.to_f / total * 100).round(1)
        log.call "[#{processed}/#{total}] (#{pct}%) #{user.name}"

        ExtractFirstNameJob.perform_later(user.id)
      end

      if should_stop?
        report_shutdown(processed: processed, remaining: total - processed, log_method: log)
      else
        log.call ""
        log.call "=== Complete: enqueued #{processed} jobs ==="
      end
    rescue => e
      log.call "[ERROR] #{e.class}: #{e.message}"
      e.backtrace.first(3).each { |line| log.call "  #{line}" }
      raise
    ensure
      file.close
    end
  end
end
