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

  desc "Re-lookup Cicero districts for users with coordinates but partial/missing district data. LIMIT=N to cap."
  task backfill_cicero_districts: :environment do
    include GracefulShutdown

    log_path = Rails.root.join("log", "backfill_cicero_districts.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    def kill_file_name = "backfill_cicero"

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ BACKFILL CICERO DISTRICTS"
      log.call "  Re-lookup districts via Cicero for users with coords but partial data"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.backfill_cicero"
      log.call "═" * 60

      # Find users with coordinates but missing full Cicero data (no us_congress/assembly/senate keys)
      candidates = User.where.not(latitude: nil, longitude: nil)
                       .where.not(districts: nil)
                       .where("districts::text != '{}'")
      # Filter to those without full Cicero data
      partial_users = candidates.select do |u|
        d = u.districts
        d.present? &&
          !d.key?("us_congress") &&
          !d.keys.any? { |k| k.match?(/_assembly$/) && d[k].present? }
      end

      # Also include users with all-nil district values (Cicero failed previously)
      all_nil_users = candidates.select do |u|
        d = u.districts
        d.present? && d.key?("congressional") && d.values.all?(&:nil?)
      end

      users = (partial_users + all_nil_users).uniq(&:id)

      limit = ENV["LIMIT"]&.to_i
      if limit && limit > 0
        users = users.first(limit)
        log.call "  LIMIT=#{limit} applied"
      end

      total = users.count
      log.call ""
      log.call "▶ #{total} users with coordinates but partial/missing Cicero district data"
      log.call "─" * 60

      cicero = CiceroDistrictService.new
      processed = 0
      succeeded = 0
      failed = 0
      skipped = 0
      step_start = Time.current

      users.each do |user|
        break if should_stop?

        processed += 1

        elapsed = Time.current - step_start
        rate = processed > 0 ? (elapsed / processed) : 0
        remaining = (total - processed) * rate
        eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
        pct = total > 0 ? ((processed.to_f / total) * 100).round(1) : 0
        prefix = "  → [#{processed}/#{total}] (#{pct}%)#{eta} [User:#{user.id}]"

        begin
          result = cicero.lookup_coordinates(lat: user.latitude.to_f, lng: user.longitude.to_f)
          if result && result[:districts].present?
            # Merge Cicero districts with existing (preserve sf_supervisor from local GIS)
            merged_districts = user.districts.merge(result[:districts])
            ocd_ids = result[:ocd_ids] || []

            # Supplement with PostGIS for BART/school_board
            District.where(district_type: %w[bart school_board])
                    .containing_point(user.latitude.to_f, user.longitude.to_f).each do |d|
              ocd_id = d.ocd_id.presence ||
                "ocd-division/country:us/state:ca/special_district:#{d.district_type}/district:#{d.code}"
              ocd_ids << ocd_id unless ocd_ids.include?(ocd_id)
            end

            primary = cicero.determine_primary_district(
              merged_districts, city: user.city, county: user.county
            )

            user.update!(
              districts: merged_districts,
              ocd_ids: ocd_ids,
              primary_district_type: primary[:type],
              primary_district_code: primary[:code]
            )
            succeeded += 1

            if processed <= 10 || processed % 100 == 0 || processed == total
              districts_str = merged_districts.map { |k, v| "#{k}=#{v}" }.join(", ")
              log.call "#{prefix} #{user.name.to_s.truncate(30)} → ✓ #{districts_str}"
            end
          else
            skipped += 1
            log.call "#{prefix} #{user.name.to_s.truncate(30)} → ✗ Cicero returned no districts"
          end
        rescue CiceroDistrictService::CiceroError => e
          failed += 1
          log.call "#{prefix} #{user.name.to_s.truncate(30)} → ✗ #{e.class}: #{e.message}"
        rescue => e
          failed += 1
          log.call "#{prefix} #{user.name.to_s.truncate(30)} → ✗ #{e.class}: #{e.message}"
          log.call e.backtrace.first(3).map { |l| "    #{l}" }.join("\n")
        end

        # Throttle: 1 Cicero API call per user, rate limit is 200/min
        sleep 0.5
      end

      duration = (Time.current - step_start).round(1)
      log.call ""
      if should_stop?
        report_shutdown(processed: processed, remaining: total - processed, log_method: log)
      end
      log.call "✓ Cicero re-lookup complete: #{succeeded} succeeded, #{failed} failed, #{skipped} no data (#{duration}s)"

      # Run OCD ID synthesis for any users that got new district data
      if succeeded > 0
        log.call ""
        log.call "▶ OCD IDs were set directly from Cicero response (no separate backfill needed)"
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ BACKFILL CICERO DISTRICTS COMPLETE (#{total_duration}s)"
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
