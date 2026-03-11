# frozen_string_literal: true

namespace :blocklist do
  # ============================================================
  # blocklist:process - Full pipeline (IDEMPOTENT)
  #
  # Runs the complete block/mute list pipeline:
  #   1. Sync blocked accounts from X API
  #   2. Sync muted accounts from X API
  #   3. Hydrate pending accounts (from file imports)
  #   4. Enrich accounts (fetch tweets + AI summary)
  #   5. Classify accounts (AI tagging)
  #   6. Scan members for matches
  #
  # Idempotent: skips recently synced (24h), already enriched,
  # already classified. X API calls minimized by staleness check.
  #
  # Also updates web pipeline cache so admin UI shows live progress.
  #
  # ENV options:
  #   FORCE=1        - Re-sync all accounts (ignore staleness)
  #   ENRICH=1       - Enable enrichment (fetch tweets + AI summary — expensive X API calls)
  #   ENRICH_TEST=1  - Enrich only 1 account (highest followers) to verify pipeline
  #
  # Examples:
  #   bin/rails blocklist:process                    # Full pipeline (enrich disabled by default)
  #   FORCE=1 bin/rails blocklist:process            # Re-sync everything
  #   ENRICH=1 bin/rails blocklist:process           # Full pipeline with enrichment
  #   ENRICH_TEST=1 bin/rails blocklist:process      # Test enrich with 1 account
  # ============================================================
  desc "Full pipeline: sync blocks/mutes, hydrate, classify, scan (ENRICH=1 to fetch tweets, FORCE=1 to re-sync)"
  task process: :environment do
    log_path = Rails.root.join("log/blocklist_process.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      task_start = Time.current
      force = ENV["FORCE"] == "1"

      log.call "═" * 70
      log.call "▶ BLOCKLIST:PROCESS — Full pipeline"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.blocklist"
      mode_parts = []
      mode_parts << (force ? "FORCE (re-sync all)" : "incremental (skip recently synced)")
      mode_parts << "ENRICH (fetch tweets + AI summary)" if ENV["ENRICH"] == "1"
      mode_parts << "ENRICH_TEST (1 account only)" if ENV["ENRICH_TEST"] == "1"
      log.call "  Mode: #{mode_parts.join(' + ')}"
      log.call "  DB: #{BlockedAccount.count} accounts (#{BlockedAccount.blocked_by_garrytan.count} blocked, #{BlockedAccount.muted_by_garrytan.count} muted)"
      log.call "═" * 70

      # ── Connection ──────────────────────────────────────────────────

      conn = SocialConnection.active.x.joins(:user)
        .where(users: { admin: true })
        .where(username: "garrytan")
        .first

      unless conn
        log.call "✗ No admin X connection for @garrytan. Connect X at /auth/x first."
        exit 1
      end

      log.call "  Using @#{conn.username} (uid: #{conn.uid})"

      # Initialize pipeline cache for web UI
      Rails.cache.write(BlocklistSyncJob::PIPELINE_CACHE_KEY,
        { stage: "syncing_blocks", started_at: Time.current, stage_started_at: Time.current },
        expires_in: 2.hours)

      service = BlocklistService.new
      service.enable_verbose_logging!
      staleness = force ? nil : 24.hours

      # ── Stage 1/6: Sync blocks ─────────────────────────────────────

      log.call ""
      log.call "▶ Stage 1/6: Sync blocked accounts from X API"
      log.call "─" * 70
      step_start = Time.current

      block_result = service.sync(connection: conn, staleness: staleness, list_type: :block)

      duration = (Time.current - step_start).round(1)
      if block_result.total_fetched == 0
        log.call "✓ Stage 1 complete: no blocked users returned (#{duration}s)"
      else
        log.call "✓ Stage 1 complete: #{block_result.total_fetched} fetched (#{block_result.created} new, #{block_result.updated} updated, #{block_result.sync_skipped} skipped, #{block_result.errors} errors) (#{duration}s)"
      end

      # ── Stage 2/6: Sync mutes ──────────────────────────────────────

      BlocklistSyncJob.update_pipeline_stage("syncing_mutes", blocks_fetched: block_result.total_fetched)

      log.call ""
      log.call "▶ Stage 2/6: Sync muted accounts from X API"
      log.call "─" * 70
      step_start = Time.current

      mute_result = service.sync(connection: conn, staleness: staleness, list_type: :mute)

      BlocklistSyncJob.update_pipeline_stage("syncing_mutes", mutes_fetched: mute_result.total_fetched)

      duration = (Time.current - step_start).round(1)
      if mute_result.total_fetched == 0
        log.call "✓ Stage 2 complete: no muted users returned (#{duration}s)"
      else
        log.call "✓ Stage 2 complete: #{mute_result.total_fetched} fetched (#{mute_result.created} new, #{mute_result.updated} updated, #{mute_result.sync_skipped} skipped, #{mute_result.errors} errors) (#{duration}s)"
      end

      # ── Stage 3/6: Hydrate pending ─────────────────────────────────

      log.call ""
      log.call "▶ Stage 3/6: Hydrate pending accounts"
      log.call "─" * 70
      step_start = Time.current

      pending_count = BlockedAccount.pending.count
      if pending_count == 0
        log.call "  0 pending accounts — nothing to hydrate"
        log.call "✓ Stage 3 complete: skipped (0.0s)"
        hydrate_result = BlocklistService::Result.new(hydrated: 0, not_found: 0)
      else
        log.call "  #{pending_count} accounts pending hydration (from file imports)"
        hydrate_result = service.hydrate
        duration = (Time.current - step_start).round(1)
        log.call "✓ Stage 3 complete: #{hydrate_result.hydrated} hydrated, #{hydrate_result.not_found} not found (#{duration}s)"
      end

      # ── Stage 4/6: Enrich ───────────────────────────────────────────
      # Disabled: fetching tweets for 43K+ blocked/muted accounts is not
      # worth the X API cost. The sync step already captures bio + metrics.
      # To re-enable: set ENRICH=1 or ENRICH_TEST=1.

      enrich_enabled = ENV["ENRICH"] == "1"
      enrich_test = ENV["ENRICH_TEST"] == "1"

      BlocklistSyncJob.update_pipeline_stage("enriching")

      log.call ""
      log.call "▶ Stage 4/6: Enrich accounts (fetch tweets + AI summary)"
      log.call "─" * 70
      step_start = Time.current

      unenriched_count = BlockedAccount.hydrated.unenriched.count

      if !enrich_enabled && !enrich_test
        log.call "  Enrichment disabled (saves X API calls). Use ENRICH=1 to enable."
        log.call "  #{unenriched_count} unenriched accounts"
        log.call "✓ Stage 4 complete: skipped (0.0s)"
        enrich_result = { enriched: 0, errors: 0, skipped: 0 }
      elsif unenriched_count == 0
        log.call "  0 accounts need enrichment — nothing to do"
        log.call "✓ Stage 4 complete: skipped (0.0s)"
        enrich_result = { enriched: 0, errors: 0, skipped: 0 }
      elsif enrich_test
        # Enrich just ONE account to verify the pipeline works without burning API quota
        account = BlockedAccount.hydrated.unenriched
          .order(Arel.sql("(public_metrics->>'followers_count')::int DESC NULLS LAST"))
          .first
        log.call "  ENRICH_TEST=1 — enriching 1 of #{unenriched_count} (highest followers)"
        log.call "  → @#{account.username || account.x_user_id} (#{account.display_name}) — #{account.followers_count} followers"
        enrich_svc = BlockListEnrichmentService.new(verbose: true)
        enrich_svc.send(:enrich_account, account)
        account.reload
        if account.enriched_at.present?
          log.call "  ✓ Enriched! Summary: #{account.diarized_summary&.truncate(200)}"
          log.call "  ✓ Tweets: #{account.recent_tweets&.length || 0} fetched"
          enrich_result = { enriched: 1, errors: 0, skipped: 0 }
        else
          log.call "  ✗ Enrichment failed (check logs)"
          enrich_result = { enriched: 0, errors: 1, skipped: 0 }
        end
        duration = (Time.current - step_start).round(1)
        log.call "✓ Stage 4 complete: test mode, 1 account (#{duration}s)"
      else
        log.call "  #{unenriched_count} accounts to enrich"
        enrich_svc = BlockListEnrichmentService.new(verbose: true)
        enrich_result = enrich_svc.enrich_pending
        duration = (Time.current - step_start).round(1)
        log.call "✓ Stage 4 complete: #{enrich_result[:enriched]} enriched, #{enrich_result[:skipped]} skipped, #{enrich_result[:errors]} errors (#{duration}s)"
      end

      # ── Stage 5/6: Classify ─────────────────────────────────────────

      BlocklistSyncJob.update_pipeline_stage("classifying")

      log.call ""
      log.call "▶ Stage 5/6: Classify accounts (AI tagging)"
      log.call "─" * 70
      step_start = Time.current

      unclassified_count = BlockedAccount.unclassified.where("tag_source IS NULL OR tag_source != 'admin'").count
      if unclassified_count == 0
        log.call "  0 accounts need classification — nothing to do"
        log.call "✓ Stage 5 complete: skipped (0.0s)"
        classify_result = { classified: 0, skipped: 0, errors: 0 }
      else
        log.call "  #{unclassified_count} accounts to classify"
        classify_svc = BlockListClassifierService.new(verbose: true)
        classify_result = classify_svc.classify_pending
        duration = (Time.current - step_start).round(1)
        log.call "✓ Stage 5 complete: #{classify_result[:classified]} classified, #{classify_result[:skipped]} skipped, #{classify_result[:errors]} errors (#{duration}s)"
      end

      # ── Stage 6/6: Scan members ─────────────────────────────────────

      log.call ""
      log.call "▶ Stage 6/6: Scan members for matches"
      log.call "─" * 70
      step_start = Time.current

      member_count = User.count
      log.call "  #{member_count} members to scan"

      # BlockListScanJob handles pipeline stage updates + "complete" marking
      BlockListScanJob.perform_now

      duration = (Time.current - step_start).round(1)
      log.call "✓ Stage 6 complete: #{member_count} members scanned, #{BlockListMatch.count} matches (#{duration}s)"

      # ── Summary ─────────────────────────────────────────────────────

      total_duration = (Time.current - task_start).round(1)

      log.call ""
      log.call "═" * 70
      log.call "✓ BLOCKLIST:PROCESS COMPLETE (#{total_duration}s)"
      log.call "─" * 70
      log.call "  Blocks:     #{block_result.total_fetched} fetched (#{block_result.created} new)"
      log.call "  Mutes:      #{mute_result.total_fetched} fetched (#{mute_result.created} new)"
      log.call "  Hydrated:   #{hydrate_result.hydrated}"
      log.call "  Enriched:   #{enrich_result[:enriched]}"
      log.call "  Classified: #{classify_result[:classified]}"
      log.call "  Matches:    #{BlockListMatch.count}"
      log.call "─" * 70
      log.call "  DB: #{BlockedAccount.count} total (#{BlockedAccount.blocked_by_garrytan.count} blocked, #{BlockedAccount.muted_by_garrytan.count} muted)"
      log.call "  Hydration: #{BlockedAccount.hydrated.count} hydrated, #{BlockedAccount.pending.count} pending, #{BlockedAccount.not_found.count} not found"
      log.call "═" * 70

    rescue => e
      BlocklistSyncJob.update_pipeline_stage("failed", error: e.message)
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  # ============================================================
  # blocklist:import - One-time file import from Twitter data export
  #
  # Imports blocked accounts from a block.js file (Twitter data export).
  # After importing, run blocklist:process to hydrate + enrich.
  #
  # Example:
  #   bin/rails "blocklist:import[path/to/block.js]"
  # ============================================================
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
    puts "[blocklist:import] Run `bin/rails blocklist:process` to hydrate, enrich, classify, and scan."
  ensure
    service&.teardown_file_logging
  end

  # ============================================================
  # blocklist:stats - Read-only statistics (no API calls)
  # ============================================================
  desc "Show block list statistics"
  task stats: :environment do
    total = BlockedAccount.count
    pending = BlockedAccount.pending.count
    hydrated = BlockedAccount.hydrated.count
    suspended = BlockedAccount.suspended.count
    not_found = BlockedAccount.not_found.count
    blocked_by_garrytan = BlockedAccount.blocked_by_garrytan.count
    muted_by_garrytan = BlockedAccount.muted_by_garrytan.count
    both = BlockedAccount.blocked_by_garrytan.muted_by_garrytan.count
    enriched = BlockedAccount.where.not(enriched_at: nil).count
    classified = BlockedAccount.where.not(classified_at: nil).count
    matches = BlockListMatch.count

    puts "═" * 50
    puts "▶ Block & Mute List Statistics"
    puts "═" * 50
    puts "  Total accounts:         #{total}"
    puts "    Blocked by @garrytan: #{blocked_by_garrytan}"
    puts "    Muted by @garrytan:   #{muted_by_garrytan}"
    puts "    Both blocked+muted:   #{both}"
    puts "─" * 50
    puts "  Hydration:"
    puts "    Hydrated:             #{hydrated}"
    puts "    Pending:              #{pending}"
    puts "    Suspended:            #{suspended}"
    puts "    Not found:            #{not_found}"
    puts "─" * 50
    puts "  Pipeline:"
    puts "    Enriched:             #{enriched}"
    puts "    Classified:           #{classified}"
    puts "    Member matches:       #{matches}"
    puts "═" * 50

    if hydrated > 0
      puts ""
      puts "Top 10 by followers:"
      puts "─" * 60
      top = BlockedAccount.hydrated.order(Arel.sql("(public_metrics->>'followers_count')::int DESC NULLS LAST")).limit(10)
      top.each_with_index do |ba, i|
        followers = ba.public_metrics["followers_count"] || 0
        flags = []
        flags << "B" if ba.blocked_by_garrytan
        flags << "M" if ba.muted_by_garrytan
        puts "  #{i + 1}. @#{ba.username} (#{ba.display_name}) — #{followers} followers [#{flags.join('+')}]"
      end
    end
  end
end
