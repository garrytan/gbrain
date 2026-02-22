# frozen_string_literal: true

namespace :news do
  # ============================================================
  # news:scan - Scan channels for news via Exa API (IDEMPOTENT)
  #
  # With no args: scans all active real channels (same as cron)
  # With channel name: scans a single channel (fuzzy match)
  #
  # Idempotent: dedup prevents duplicate articles within 7 days
  #
  # Pipeline:
  #   Phase 1: Exa search per channel (20 results, 3 days, 0.5s delay)
  #   Phase 2: Sonnet clusters articles into scored story pitches
  #
  # Examples:
  #   bin/rails news:scan                                # All channels
  #   bin/rails "news:scan[Housing]"                     # Single channel (fuzzy)
  #   bin/rails "news:scan[Housing & YIMBY]"             # Exact name
  #
  # Kill file: touch tmp/.kill.news_scan
  # ============================================================
  desc "Scan channels for news (default: all active channels)"
  task :scan, [:channel_name] => :environment do |_task, args|
    include GracefulShutdown

    def kill_file_name; "news_scan"; end

    log_path = Rails.root.join("log/news_scan.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S.%L")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      log.call "═" * 60
      log.call "▶ NEWS SCAN"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.news_scan"
      log.call "═" * 60

      service = NewsScanService.new(verbose: true)

      if args[:channel_name].present?
        # Single channel mode
        channel = Channel.active.real.where("name ILIKE ?", "%#{args[:channel_name]}%").first

        unless channel
          log.call "✗ ERROR: No active channel matching '#{args[:channel_name]}'"
          log.call ""
          log.call "  Available channels:"
          Channel.active.real.order(:name).each do |ch|
            log.call "    - #{ch.display_name} (#{ch.channel_type})"
          end
          log.call ""
          log.call "  Usage: bin/rails \"news:scan[Housing & YIMBY]\""
          exit 1
        end

        log.call "  Channel: #{channel.display_name} (#{channel.channel_type})"
        log.call "  Query: #{channel.exa_search_query}"
        log.call "─" * 60

        scan = service.run_for_channel!(channel)

        log.call ""
        log.call "═" * 60
        log.call "✓ NEWS SCAN COMPLETE"
        log.call "  Articles: #{scan.article_count}"
        log.call "  Clusters: #{scan.cluster_count}"
        log.call "  Duration: #{scan.duration_ms}ms"
        log.call "═" * 60
      else
        # Full scan mode
        channels = Channel.active.real
        log.call "  Channels: #{channels.count} active"
        log.call "─" * 60

        scan = service.run!

        log.call ""
        log.call "═" * 60
        log.call "✓ NEWS SCAN COMPLETE"
        log.call "  Channels: #{scan.channel_count}"
        log.call "  Articles: #{scan.article_count}"
        log.call "  Clusters: #{scan.cluster_count}"
        log.call "  Duration: #{scan.duration_ms}ms"
        if scan.error_message.present?
          log.call "  Errors: #{scan.error_message}"
        end
        log.call "═" * 60
      end

    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  # ============================================================
  # news:status - Show recent news scan statistics
  #
  # Quick diagnostic: recent scans, article/cluster counts, channels.
  # No file logging — stdout only.
  #
  # Examples:
  #   bin/rails news:status
  # ============================================================
  desc "Show recent news scan statistics"
  task status: :environment do
    puts "═" * 60
    puts "NEWS SCAN STATUS"
    puts "═" * 60

    # Active channels
    active_channels = Channel.active.real.count
    puts ""
    puts "Active channels: #{active_channels}"

    # Recent scans
    recent_scans = NewsScan.recent.limit(10)
    if recent_scans.any?
      puts ""
      puts "Recent scans:"
      puts "─" * 60
      recent_scans.each do |scan|
        status_icon = case scan.status
                      when "complete" then "✓"
                      when "failed" then "✗"
                      else "▶"
                      end
        duration = scan.duration_ms ? "#{scan.duration_ms}ms" : "—"
        time = scan.created_at.strftime("%b %d %H:%M")
        puts "  #{status_icon} ##{scan.id} [#{time}] #{scan.status.ljust(10)} " \
             "#{scan.article_count || 0} articles, #{scan.cluster_count || 0} clusters (#{duration})"
        if scan.error_message.present?
          puts "    Error: #{scan.error_message.truncate(100)}"
        end
      end
    else
      puts ""
      puts "No scans yet."
    end

    # Article stats
    total_articles = NewsScanArticle.count
    recent_articles = NewsScanArticle.where("created_at > ?", 7.days.ago).count
    puts ""
    puts "Articles: #{total_articles} total, #{recent_articles} in last 7 days"

    # Cluster stats
    total_clusters = NewsScanCluster.count
    active_clusters = NewsScanCluster.where(dismissed: false).count
    dismissed_clusters = NewsScanCluster.where(dismissed: true).count
    puts "Clusters: #{total_clusters} total (#{active_clusters} active, #{dismissed_clusters} dismissed)"

    # Top channels by cluster count
    top_channels = NewsScanCluster
      .where("news_scan_clusters.created_at > ?", 7.days.ago)
      .where(dismissed: false)
      .joins(:channel)
      .group("channels.name")
      .order("count_all DESC")
      .limit(5)
      .count
    if top_channels.any?
      puts ""
      puts "Top channels (last 7 days by cluster count):"
      top_channels.each do |name, count|
        puts "  #{name}: #{count} clusters"
      end
    end

    puts ""
    puts "═" * 60
  end
end
