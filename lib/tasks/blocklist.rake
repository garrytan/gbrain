namespace :blocklist do
  desc "Import blocked accounts from Twitter data export block.js file"
  task :import, [:file_path] => :environment do |_t, args|
    file_path = args[:file_path]
    abort "Usage: bin/rails \"blocklist:import[path/to/block.js]\"" unless file_path

    log_file = Rails.root.join("log", "blocklist_import.log")
    log = File.open(log_file, "w")
    log.sync = true

    tee = ->(msg) { puts msg; log.puts msg }

    tee.call "[blocklist:import] Log: #{log_file}"
    tee.call "[blocklist:import] Reading #{file_path}..."

    begin
      raw = File.read(file_path)

      # Strip JS variable assignment: window.YTD.block.part0 = [...]
      json_str = raw.sub(/\Awindow\.YTD\.block\.part\d+\s*=\s*/, "")
      entries = JSON.parse(json_str)

      tee.call "[blocklist:import] Found #{entries.length} blocked accounts"

      imported = 0
      skipped = 0
      start_time = Time.now

      entries.each_with_index do |entry, i|
        blocking = entry["blocking"] || entry
        x_user_id = blocking["accountId"]

        next unless x_user_id.present?

        begin
          BlockedAccount.find_or_create_by!(x_user_id: x_user_id) do |ba|
            ba.blocked_by_garrytan = true
            ba.hydration_status = "pending"
          end
          imported += 1
        rescue ActiveRecord::RecordNotUnique
          skipped += 1
        end

        if (i + 1) % 1000 == 0
          elapsed = Time.now - start_time
          rate = (i + 1) / elapsed
          eta = ((entries.length - i - 1) / rate).round
          tee.call "[blocklist:import] [#{i + 1}/#{entries.length}] #{((i + 1) * 100.0 / entries.length).round(1)}% ETA: #{eta}s"
        end
      end

      tee.call "[blocklist:import] Done! Imported: #{imported}, Already existed: #{skipped}"
      tee.call "[blocklist:import] Total in DB: #{BlockedAccount.count}"
    rescue => e
      tee.call "[blocklist:import] ERROR: #{e.class}: #{e.message}"
      tee.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log.close
    end
  end

  desc "Hydrate blocked accounts with profile data from X API (batch lookup)"
  task hydrate: :environment do
    include GracefulShutdown

    log_file = Rails.root.join("log", "blocklist_hydrate.log")
    log = File.open(log_file, "w")
    log.sync = true

    tee = ->(msg) { puts msg; log.puts msg }

    tee.call "[blocklist:hydrate] Log: #{log_file}"
    tee.call "[blocklist:hydrate] #{kill_file_instructions}"

    begin
      pending = BlockedAccount.pending
      total = pending.count
      tee.call "[blocklist:hydrate] #{total} accounts to hydrate"

      if total == 0
        tee.call "[blocklist:hydrate] Nothing to do."
        next
      end

      api = XApiService.new
      processed = 0
      hydrated = 0
      suspended = 0
      not_found_count = 0
      start_time = Time.now

      pending.in_batches(of: 100) do |batch|
        if should_stop?
          log_shutdown(tee)
          report_shutdown(processed: processed, remaining: total - processed, log_method: tee)
          break
        end

        ids = batch.pluck(:x_user_id)

        begin
          users = api.lookup_users_by_ids(ids)
          found_ids = users.map { |u| u["id"] }.to_set

          users.each do |user_data|
            account = BlockedAccount.find_by(x_user_id: user_data["id"])
            next unless account

            account.update!(
              username: user_data["username"],
              display_name: user_data["name"],
              bio: user_data["description"],
              profile_image_url: user_data["profile_image_url"],
              public_metrics: user_data["public_metrics"] || {},
              hydration_status: "hydrated",
              hydrated_at: Time.current
            )
            hydrated += 1
          end

          # Mark missing IDs (suspended or deleted accounts)
          missing_ids = ids - found_ids.to_a
          if missing_ids.any?
            BlockedAccount.where(x_user_id: missing_ids).update_all(
              hydration_status: "not_found",
              hydrated_at: Time.current
            )
            not_found_count += missing_ids.length
          end
        rescue XApiService::RateLimitError => e
          wait_time = e.retry_delay
          tee.call "[blocklist:hydrate] Rate limited. Waiting #{wait_time}s..."
          sleep(wait_time)
          retry
        rescue XApiService::ApiError => e
          tee.call "[blocklist:hydrate] API error: #{e.message}. Skipping batch."
        end

        processed += ids.length
        elapsed = Time.now - start_time
        rate = processed / elapsed
        eta = ((total - processed) / rate).round

        tee.call "[blocklist:hydrate] [#{processed}/#{total}] #{(processed * 100.0 / total).round(1)}% ETA: #{eta}s | hydrated: #{hydrated}, not_found: #{not_found_count}"

        # Brief pause between batches to be nice to the API
        sleep(0.5)
      end

      tee.call "[blocklist:hydrate] Done! Hydrated: #{hydrated}, Not found: #{not_found_count}"
      tee.call "[blocklist:hydrate] DB totals: pending=#{BlockedAccount.pending.count}, hydrated=#{BlockedAccount.hydrated.count}, not_found=#{BlockedAccount.not_found.count}"
    rescue => e
      tee.call "[blocklist:hydrate] ERROR: #{e.class}: #{e.message}"
      tee.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log.close
    end
  end

  desc "Sync block list from X API using admin's OAuth token"
  task sync: :environment do
    # Set up file logging per CLAUDE.md standard
    log_path = Rails.root.join("log/blocklist_sync.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%Y-%m-%d %H:%M:%S")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      log.call "=" * 60
      log.call "blocklist:sync started"
      log.call "Log file: #{log_path}"
      log.call "=" * 60

      # Find admin connection
      conn = SocialConnection.active.x.joins(:user)
        .where(users: { admin: true })
        .where(username: "garrytan")
        .first

      unless conn
        log.call "ERROR: No admin X connection for @garrytan found"
        log.call "  An admin user must connect X at /auth/x first"
        abort
      end

      log.call "Found connection: @#{conn.username} (uid: #{conn.uid})"
      log.call "  Token present: #{conn.access_token.present?}"
      log.call "  Token expires: #{conn.token_expires_at&.strftime('%Y-%m-%d %H:%M:%S') || 'nil'}"
      log.call "  Token expired: #{conn.token_expired?}"

      # Refresh token if needed
      token = conn.fresh_access_token!
      unless token
        log.call "ERROR: Could not get valid token"
        log.call "  Reconnect X at /auth/x to get fresh OAuth tokens"
        abort
      end
      log.call "Access token ready (expires: #{conn.reload.token_expires_at.strftime('%Y-%m-%d %H:%M:%S')})"

      # ─── Fetch + upsert blocked users (stream per page) ──
      log.call "-" * 60
      log.call "Fetching + upserting blocked users (streaming per page)..."

      api = XApiService.new(bearer_token: token, logger: log)
      created = 0
      updated = 0
      errors = 0
      total_fetched = 0
      start_time = Time.now

      api.fetch_blocked_users(user_id: conn.uid) do |page_users|
        page_users.each do |user_data|
          begin
            ba = BlockedAccount.find_or_initialize_by(x_user_id: user_data["id"])
            was_new = ba.new_record?

            ba.username = user_data["username"]
            ba.display_name = user_data["name"]
            ba.bio = user_data["description"]
            ba.profile_image_url = user_data["profile_image_url"]
            ba.public_metrics = user_data["public_metrics"] || {}
            ba.blocked_by_garrytan = true
            ba.hydration_status = "hydrated"
            ba.hydrated_at = Time.current
            ba.save!

            was_new ? created += 1 : updated += 1
          rescue => e
            errors += 1
            log.call "  ERROR saving #{user_data['username']}: #{e.class}: #{e.message}"
          end
        end
        total_fetched += page_users.length
        log.call "  Upserted page (#{page_users.length} users) | created: #{created}, updated: #{updated}, errors: #{errors}"
      end

      if total_fetched == 0
        log.call "No blocked users returned. Done."
        next
      end

      # ─── Summary ──────────────────────────────────────────
      elapsed = (Time.now - start_time).round(1)
      log.call "=" * 60
      log.call "blocklist:sync complete (#{elapsed}s)"
      log.call "  Fetched: #{total_fetched}"
      log.call "  Created: #{created}"
      log.call "  Updated: #{updated}"
      log.call "  Errors:  #{errors}"
      log.call "  DB total: #{BlockedAccount.count} (#{BlockedAccount.blocked_by_garrytan.count} blocked by @garrytan)"
      log.call "=" * 60

    rescue => e
      log.call "FATAL ERROR: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Show block list statistics"
  task stats: :environment do
    total = BlockedAccount.count
    pending = BlockedAccount.pending.count
    hydrated = BlockedAccount.hydrated.count
    suspended = BlockedAccount.suspended.count
    not_found = BlockedAccount.not_found.count
    blocked_by_garrytan = BlockedAccount.blocked_by_garrytan.count

    puts "Block List Statistics"
    puts "─" * 40
    puts "Total accounts:        #{total}"
    puts "  Pending hydration:   #{pending}"
    puts "  Hydrated:            #{hydrated}"
    puts "  Suspended:           #{suspended}"
    puts "  Not found:           #{not_found}"
    puts "  Blocked by @garrytan: #{blocked_by_garrytan}"
    puts ""

    if hydrated > 0
      top = BlockedAccount.hydrated.order(Arel.sql("(public_metrics->>'followers_count')::int DESC NULLS LAST")).limit(10)
      puts "Top 10 blocked accounts by followers:"
      puts "─" * 60
      top.each_with_index do |ba, i|
        followers = ba.public_metrics["followers_count"] || 0
        puts "  #{i + 1}. @#{ba.username} (#{ba.display_name}) — #{followers} followers"
      end
    end
  end

  # Helper for GracefulShutdown in rake context
  def kill_file_name
    "blocklist"
  end
end
