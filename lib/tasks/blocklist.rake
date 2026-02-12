namespace :blocklist do
  desc "Import blocked accounts from Twitter data export block.js file"
  task :import, [:file_path] => :environment do |_t, args|
    file_path = args[:file_path]
    abort "Usage: bin/rails \"blocklist:import[path/to/block.js]\"" unless file_path

    service = BlocklistService.new
    service.enable_verbose_logging!
    service.setup_file_logging(Rails.root.join("log", "blocklist_import.log"))

    result = service.import(file_path)

    puts "[blocklist:import] Done! Imported: #{result.imported}, Already existed: #{result.skipped}"
    puts "[blocklist:import] Total in DB: #{BlockedAccount.count}"
  ensure
    service&.teardown_file_logging
  end

  desc "Hydrate blocked accounts with profile data from X API (batch lookup)"
  task hydrate: :environment do
    service = BlocklistService.new
    service.enable_verbose_logging!
    service.setup_file_logging(Rails.root.join("log", "blocklist_hydrate.log"))

    puts "[blocklist:hydrate] #{service.kill_file_instructions}"

    result = service.hydrate

    puts "[blocklist:hydrate] Done! Hydrated: #{result.hydrated}, Not found: #{result.not_found}"
    puts "[blocklist:hydrate] DB totals: pending=#{BlockedAccount.pending.count}, hydrated=#{BlockedAccount.hydrated.count}, not_found=#{BlockedAccount.not_found.count}"
  ensure
    service&.teardown_file_logging
  end

  desc "Sync block list from X API using admin's OAuth token (FORCE=1 to re-sync all, DISCOVER=1 to find new only)"
  task sync: :environment do
    service = BlocklistService.new
    service.enable_verbose_logging!
    service.setup_file_logging(Rails.root.join("log", "blocklist_sync.log"))

    force = ENV["FORCE"] == "1"
    discover = ENV["DISCOVER"] == "1"

    conn = SocialConnection.active.x.joins(:user)
      .where(users: { admin: true })
      .where(username: "garrytan")
      .first

    unless conn
      abort "[blocklist:sync] ERROR: No admin X connection for @garrytan found. An admin user must connect X at /auth/x first."
    end

    mode = if discover
      "DISCOVER (skip known, find new — pages through ALL)"
    elsif force
      "FORCE (re-sync all)"
    else
      "incremental (skip recently synced)"
    end

    puts "═══════════════════════════════════════════════════════════════"
    puts "▶ blocklist:sync — @#{conn.username}"
    puts "  Mode: #{mode}"
    puts "  DB: #{BlockedAccount.count} blocked accounts"
    puts "  #{service.kill_file_instructions}"
    puts "═══════════════════════════════════════════════════════════════"

    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    staleness = force ? nil : 24.hours
    result = service.sync(connection: conn, staleness: staleness, discover: discover)
    elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time

    puts "═══════════════════════════════════════════════════════════════"
    if result.total_fetched == 0
      puts "✓ No blocked users returned. (%.1fs)" % elapsed
    else
      rate = (result.total_fetched / elapsed).round(1)
      puts "✓ Done in %.1fs (%s users/sec)" % [elapsed, rate]
      puts "  Fetched: #{result.total_fetched} | New: #{result.created} | Updated: #{result.updated} | Skipped: #{result.sync_skipped} | Errors: #{result.errors}"
      puts "  DB total: #{BlockedAccount.count} (#{BlockedAccount.blocked_by_garrytan.count} blocked by @garrytan)"
    end
    puts "═══════════════════════════════════════════════════════════════"
  ensure
    service&.teardown_file_logging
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
end
