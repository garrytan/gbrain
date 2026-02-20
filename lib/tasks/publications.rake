namespace :publications do
  desc "Seed all publications from db/seeds/publications.rb"
  task seed: :environment do
    load Rails.root.join("db/seeds/publications.rb")
  end

  desc "Analyze a publication to discover URLs"
  task :analyze, [ :slug ] => :environment do |t, args|
    pub = Publication.find_by!(slug: args[:slug])
    puts "Analyzing #{pub.name}..."
    PublicationAnalyzeJob.perform_now(pub.id)
    pub.reload
    puts "Done. Found #{pub.crawl_notes&.dig('total_discovered') || 0} URLs."
    puts "New URLs: #{pub.crawl_notes&.dig('new_count') || 0}"
  end

  desc "Analyze all active publications"
  task analyze_all: :environment do
    Publication.active.find_each do |pub|
      puts "Analyzing #{pub.name}..."
      PublicationAnalyzeJob.perform_now(pub.id)
      pub.reload
      puts "  Found #{pub.crawl_notes&.dig('total_discovered') || 0} URLs (#{pub.crawl_notes&.dig('new_count') || 0} new)"
    end
    puts "All publications analyzed."
  end

  desc "Sync a publication (crawl new articles)"
  task :sync, [ :slug ] => :environment do |t, args|
    log_path = Rails.root.join("log/publication_sync.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      pub = Publication.find_by!(slug: args[:slug])
      log.call "Syncing #{pub.name} (#{pub.slug})..."
      log.call "Log file: #{log_path}"
      PublicationSyncJob.perform_now(pub.id, logger: log)
      pub.reload
      log.call "Done. Total articles: #{pub.article_count}"
    rescue => e
      log.call "ERROR: #{e.class} - #{e.message}"
      log.call e.backtrace&.first(5)&.join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Sync all active publications (skips API-only pubs)"
  task sync_all: :environment do
    log_path = Rails.root.join("log/publication_sync.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      pubs = Publication.active.where(scraper_type: "firecrawl").order(:name)
      total = pubs.count

      log.call "=" * 60
      log.call "publications:sync_all started"
      log.call "Log file: #{log_path}"
      log.call "#{total} publications to sync (skipping API-only)"
      log.call "=" * 60

      pubs.each_with_index do |pub, index|
        pct = ((index + 1).to_f / total * 100).round
        log.call ""
        log.call "-" * 60
        log.call "[#{index + 1}/#{total}] (#{pct}%) #{pub.name} (#{pub.article_count || 0} existing articles)"
        log.call "-" * 60

        begin
          PublicationSyncJob.perform_now(pub.id, logger: log)
          pub.reload
          log.call "  Done. Total articles: #{pub.article_count}"
        rescue => e
          log.call "  FAILED: #{e.class} - #{e.message}"
          log.call e.backtrace&.first(3)&.join("\n  ")
          # Continue with next publication
        end
      end

      log.call ""
      log.call "=" * 60
      log.call "All publications synced."
      log.call "=" * 60
    rescue => e
      log.call "FATAL: #{e.class} - #{e.message}"
      log.call e.backtrace&.first(5)&.join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Fix misattributed articles (off-domain URLs assigned to wrong publication)"
  task fix_misattributed: :environment do
    log_path = Rails.root.join("log/fix_misattributed.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ FIX MISATTRIBUTED ARTICLES"
      log.call "  Log file: #{log_path}"
      log.call "═" * 60

      publications = Publication.where.not(root_url: [nil, ""])
      total_fixed = 0
      total_checked = 0

      publications.find_each do |pub|
        next unless pub.domain.present?

        sources = ContentSource.where(publication_id: pub.id).where.not(source_url: [nil, ""])
        count = sources.count
        next if count == 0

        log.call ""
        log.call "─" * 60
        log.call "▶ #{pub.name} (#{pub.domain}) — #{count} articles"

        misattributed = []
        sources.find_each do |source|
          total_checked += 1
          unless pub.owns_url?(source.source_url)
            misattributed << source
          end
        end

        if misattributed.any?
          log.call "  ✗ #{misattributed.count} misattributed articles found"

          misattributed.each_with_index do |source, i|
            if i < 10 || i == misattributed.count - 1
              log.call "    → [#{i + 1}/#{misattributed.count}] #{source.source_url.truncate(80)}"
            elsif i == 10
              log.call "    → ... (#{misattributed.count - 11} more)"
            end
          end

          # Nullify publication_id for misattributed articles
          ids = misattributed.map(&:id)
          ContentSource.where(id: ids).update_all(publication_id: nil)
          total_fixed += misattributed.count

          log.call "  ✓ Nullified publication_id on #{misattributed.count} articles"
        else
          log.call "  ✓ All articles on-domain"
        end
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ FIX MISATTRIBUTED COMPLETE (#{total_duration}s)"
      log.call "  Checked: #{total_checked} articles"
      log.call "  Fixed: #{total_fixed} articles (publication_id set to NULL)"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "List all publications"
  task list: :environment do
    puts "Publications:"
    puts "-" * 90
    puts "#{'SLUG'.ljust(20)} #{'NAME'.ljust(25)} #{'STATUS'.ljust(10)} #{'ARTICLES'.ljust(10)} LAST CRAWLED"
    puts "-" * 90
    Publication.order(:name).each do |pub|
      status = pub.active? ? "active" : "inactive"
      last_crawled = pub.last_crawled_at&.strftime("%Y-%m-%d %H:%M") || "never"
      puts "#{pub.slug.ljust(20)} #{pub.name.ljust(25)} #{status.ljust(10)} #{(pub.article_count || 0).to_s.ljust(10)} #{last_crawled}"
    end
  end
end
