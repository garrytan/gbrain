# frozen_string_literal: true

# Recovery rake tasks for retrying failed processing
#
# Usage:
#   rake recovery:status              # Show error counts by type
#   rake recovery:media               # Retry failed media downloads/OCR
#   rake recovery:articles            # Retry failed article crawls
#   rake recovery:bundles             # Recompute bundle completeness
#   rake recovery:all                 # Run all recovery tasks
#
namespace :recovery do
  desc "Show error counts and recovery status"
  task status: :environment do
    puts "\n" + "=" * 60
    puts "RECOVERY STATUS"
    puts "=" * 60

    # Media errors
    puts "\nCONTENT MEDIA:"
    puts "  Pending:        #{ContentMedia.where(processing_status: :pending).count}"
    puts "  Downloading:    #{ContentMedia.where(processing_status: :downloading).count}"
    puts "  Downloaded:     #{ContentMedia.where(processing_status: :downloaded).count}"
    puts "  Processing OCR: #{ContentMedia.where(processing_status: :processing_ocr).count}"
    puts "  Processing TX:  #{ContentMedia.where(processing_status: :processing_transcription).count}"
    puts "  Complete:       #{ContentMedia.where(processing_status: :complete).count}"
    puts "  Errored:        #{ContentMedia.errored.count}"
    puts "    - Retriable:  #{ContentMedia.retriable.count}"
    puts "    - Permanent:  #{ContentMedia.failed_permanently.count}"
    puts "  Stuck:          #{ContentMedia.stuck.count}"

    # Article errors
    puts "\nCONTENT SOURCES (articles):"
    articles = ContentSource.where.not(source_type: :tweet)
    puts "  Pending:        #{articles.where(crawl_status: :pending).count}"
    puts "  Crawling:       #{articles.where(crawl_status: :crawling).count}"
    puts "  Crawled:        #{articles.where(crawl_status: :crawled).count}"
    puts "  Processing:     #{articles.where(crawl_status: :processing).count}"
    puts "  Complete:       #{articles.where(crawl_status: :complete).count}"
    puts "  Errored:        #{articles.crawl_errored.count}"
    puts "    - Retriable:  #{articles.crawl_retriable.count}"
    puts "    - Permanent:  #{articles.crawl_failed_permanently.count}"
    puts "  Stuck:          #{articles.crawl_stuck.count}"

    # Bundle completeness
    puts "\nCONTENT BUNDLES:"
    puts "  Pending:        #{ContentBundle.pending_completeness.count}"
    puts "  Incomplete:     #{ContentBundle.incomplete_bundles.count}"
    puts "  Complete:       #{ContentBundle.complete_bundles.count}"
    puts "  Ready for post: #{ContentBundle.ready_for_post_generation.count}"

    puts "\n" + "=" * 60
  end

  desc "Retry failed media downloads and processing"
  task media: :environment do
    puts "\n[Recovery] Starting media recovery..."

    retriable = ContentMedia.retriable.includes(:content_source)
    total = retriable.count
    puts "[Recovery] Found #{total} retriable media items"

    return if total.zero?

    processor = ContentMediaProcessor.new

    retriable.find_each.with_index do |media, index|
      puts "[Recovery] [#{index + 1}/#{total}] Processing media ##{media.id} (#{media.media_type})"

      begin
        # Reset status and retry
        media.reset_for_retry!

        case media.processing_status_before_last_save
        when "pending", "downloading"
          # Re-download
          if media.original_url.present?
            media.mark_downloading!
            processor.download_media(media)
            media.mark_downloaded!
          end
        when "downloaded", "processing_ocr"
          # Re-run OCR
          if media.photo? && media.file.attached?
            media.mark_processing_ocr!
            processor.run_ocr(media)
          end
          media.mark_complete!
        when "processing_transcription"
          # Re-run transcription
          if media.video?
            media.mark_processing_transcription!
            VideoTranscriber.new.transcribe(media)
          end
          media.mark_complete!
        else
          media.mark_complete!
        end

        puts "  -> Success"
      rescue => e
        media.mark_error!(e.message)
        puts "  -> ERROR: #{e.class}: #{e.message}"
        puts "    #{e.backtrace.first(20).join("\n    ")}"
      end
    end

    puts "\n[Recovery] Media recovery complete"
  end

  desc "Retry failed article crawls"
  task articles: :environment do
    puts "\n[Recovery] Starting article crawl recovery..."

    retriable = ContentSource.crawl_retriable.where.not(source_type: :tweet)
    total = retriable.count
    puts "[Recovery] Found #{total} retriable articles"

    return if total.zero?

    service = FirecrawlService.new

    retriable.find_each.with_index do |article, index|
      puts "[Recovery] [#{index + 1}/#{total}] Recrawling #{article.source_url.truncate(60)}"

      begin
        article.reset_crawl_for_retry!
        article.mark_crawling!

        # Re-crawl
        result = service.scrape(article.source_url)

        if result[:success]
          article.update!(
            raw_content: result[:markdown] || result[:content],
            title: result[:title] || article.title,
            metadata: (article.metadata || {}).merge(result[:metadata] || {})
          )
          article.mark_crawl_complete!
          puts "  -> Success"
        else
          article.mark_crawl_error!(result[:error] || "Unknown error")
          puts "  -> ERROR: #{result[:error]}"
        end
      rescue => e
        article.mark_crawl_error!(e.message)
        puts "  -> ERROR: #{e.class}: #{e.message}"
        puts "    #{e.backtrace.first(20).join("\n    ")}"
      end

      sleep(1) # Rate limit
    end

    puts "\n[Recovery] Article recovery complete"
  end

  desc "Recompute bundle completeness and trigger post generation for newly complete"
  task bundles: :environment do
    puts "\n[Recovery] Starting bundle completeness check..."

    # Check all pending/incomplete bundles
    bundles = ContentBundle.where(completeness_status: [:pending, :incomplete])
    total = bundles.count
    puts "[Recovery] Found #{total} bundles to check"

    newly_complete = 0
    still_incomplete = 0

    bundles.find_each.with_index do |bundle, index|
      result = bundle.check_completeness!

      if result[:complete]
        newly_complete += 1
        puts "[Recovery] [#{index + 1}/#{total}] Bundle ##{bundle.id}: NOW COMPLETE"

        # Trigger post generation if worthy and no post exists
        if bundle.post_worthy? && bundle.post.nil?
          puts "  -> Triggering post generation..."
          GeneratePostJob.perform_later(bundle.id)
        end
      else
        still_incomplete += 1
        puts "[Recovery] [#{index + 1}/#{total}] Bundle ##{bundle.id}: still incomplete"
        result[:issues].first(3).each { |issue| puts "    - #{issue.truncate(80)}" }
      end
    end

    puts "\n[Recovery] Bundle check complete"
    puts "  Newly complete: #{newly_complete}"
    puts "  Still incomplete: #{still_incomplete}"
  end

  desc "Reset stuck items (processing > 1 hour)"
  task unstick: :environment do
    puts "\n[Recovery] Resetting stuck items..."

    # Stuck media
    stuck_media = ContentMedia.stuck
    puts "[Recovery] Found #{stuck_media.count} stuck media items"
    stuck_media.update_all(processing_status: :error, last_error: "Reset: stuck in processing state")

    # Stuck articles
    stuck_articles = ContentSource.crawl_stuck
    puts "[Recovery] Found #{stuck_articles.count} stuck articles"
    stuck_articles.update_all(crawl_status: :error, last_error: "Reset: stuck in processing state")

    puts "[Recovery] Stuck items reset to error state (will be picked up by retry tasks)"
  end

  desc "Run all recovery tasks"
  task all: :environment do
    Rake::Task["recovery:status"].invoke
    Rake::Task["recovery:unstick"].invoke
    Rake::Task["recovery:media"].invoke
    Rake::Task["recovery:articles"].invoke
    Rake::Task["recovery:bundles"].invoke
    Rake::Task["recovery:status"].invoke
  end

  desc "Show detailed errors for debugging"
  task errors: :environment do
    puts "\n" + "=" * 60
    puts "RECENT ERRORS (last 24h)"
    puts "=" * 60

    puts "\nMEDIA ERRORS:"
    ContentMedia.errored.where("last_attempted_at > ?", 24.hours.ago)
                .order(last_attempted_at: :desc)
                .limit(20).each do |media|
      puts "  ##{media.id} (#{media.media_type}) - #{media.error_count} attempts"
      puts "    Source: #{media.content_source&.source_url&.truncate(60)}"
      puts "    Error: #{media.last_error&.truncate(100)}"
      puts ""
    end

    puts "\nARTICLE ERRORS:"
    ContentSource.crawl_errored.where("last_attempted_at > ?", 24.hours.ago)
                 .order(last_attempted_at: :desc)
                 .limit(20).each do |article|
      puts "  ##{article.id} - #{article.error_count} attempts"
      puts "    URL: #{article.source_url.truncate(60)}"
      puts "    Error: #{article.last_error&.truncate(100)}"
      puts ""
    end
  end
end
