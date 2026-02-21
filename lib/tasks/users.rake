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

  desc "Geocode membership.location → user districts for users missing district data"
  task backfill_districts: :environment do
    include GracefulShutdown

    log_path = Rails.root.join("log", "backfill_districts.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    def kill_file_name = "backfill_districts"

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ BACKFILL DISTRICTS"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.backfill_districts"
      log.call "═" * 60

      users = User.joins(:membership)
        .where("memberships.location IS NOT NULL AND memberships.location != ''")
        .where("users.districts = '{}' OR users.districts IS NULL")
      total = users.count

      log.call ""
      log.call "▶ Geocoding #{total} users with membership.location but no districts"
      log.call "─" * 60

      processed = 0
      succeeded = 0
      failed = 0
      step_start = Time.current

      users.find_each do |user|
        break if should_stop?

        processed += 1
        location = user.membership.location

        elapsed = Time.current - step_start
        rate = processed > 0 ? (elapsed / processed) : 0
        remaining = (total - processed) * rate
        eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
        pct = total > 0 ? ((processed.to_f / total) * 100).round(1) : 0
        prefix = "  → [#{processed}/#{total}] (#{pct}%)#{eta} [User:#{user.id}]"

        begin
          result = AddressGeocodeService.geocode(location)
          if result && result[:districts].present?
            user.update_from_geocode_result(result)
            succeeded += 1
            districts_str = result[:districts].map { |k, v| "#{k}=#{v}" }.join(", ")
            # Log first 10, every 50th, and last
            if processed <= 10 || processed % 50 == 0 || processed == total
              log.call "#{prefix} \"#{location.to_s.truncate(40)}\" → ✓ #{districts_str}"
            end
          else
            failed += 1
            log.call "#{prefix} \"#{location.to_s.truncate(40)}\" → ✗ geocode failed"
          end
        rescue => e
          failed += 1
          log.call "#{prefix} \"#{location.to_s.truncate(40)}\" → ✗ #{e.class}: #{e.message}"
          log.call e.backtrace.first(3).map { |l| "    #{l}" }.join("\n")
        end

        # Throttle: ~2 users/sec accounts for multiple API calls per user
        # (Google Maps geocode + Cicero district lookup = 2-3 calls each)
        sleep 1.5
      end

      duration = (Time.current - step_start).round(1)
      log.call ""
      if should_stop?
        report_shutdown(processed: processed, remaining: total - processed, log_method: log)
      end
      log.call "✓ Geocoding complete: #{succeeded} succeeded, #{failed} failed out of #{processed} processed (#{duration}s)"

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ BACKFILL DISTRICTS COMPLETE (#{total_duration}s)"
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
