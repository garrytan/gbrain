namespace :news_bias do
  desc "Delete all article analyses, figure/entity mentions, and clear queued bias jobs"
  task reset: :environment do
    puts "=" * 60
    puts "▶ NEWS BIAS: RESET"
    puts "=" * 60

    # Step 1: Kill queued ArticleBiasAnalysisJob jobs
    puts ""
    puts "▶ Step 1: Clear queued ArticleBiasAnalysisJob jobs"
    puts "-" * 60
    bias_jobs = SolidQueue::Job.where(class_name: "ArticleBiasAnalysisJob").where(finished_at: nil)
    bulk_bias_jobs = SolidQueue::Job.where(class_name: "BulkJob").where(finished_at: nil)
      .where("arguments LIKE ?", "%ArticleBiasAnalysisJob%")
    direct_count = bias_jobs.count
    bulk_count = bulk_bias_jobs.count
    puts "  Direct ArticleBiasAnalysisJob: #{direct_count}"
    puts "  BulkJob(ArticleBiasAnalysisJob): #{bulk_count}"

    if direct_count > 0
      # Clear executions first, then jobs
      job_ids = bias_jobs.pluck(:id)
      SolidQueue::ReadyExecution.where(job_id: job_ids).delete_all
      SolidQueue::ScheduledExecution.where(job_id: job_ids).delete_all
      SolidQueue::FailedExecution.where(job_id: job_ids).delete_all
      bias_jobs.delete_all
    end
    if bulk_count > 0
      job_ids = bulk_bias_jobs.pluck(:id)
      SolidQueue::ReadyExecution.where(job_id: job_ids).delete_all
      SolidQueue::ScheduledExecution.where(job_id: job_ids).delete_all
      SolidQueue::FailedExecution.where(job_id: job_ids).delete_all
      bulk_bias_jobs.delete_all
    end
    puts "✓ Cleared #{direct_count + bulk_count} queued jobs"

    # Step 2: Delete mention join records
    puts ""
    puts "▶ Step 2: Clear figure/entity mentions"
    puts "-" * 60
    figure_mentions = ArticleFigureMention.count
    entity_mentions = ArticleEntityMention.count
    ArticleFigureMention.delete_all
    ArticleEntityMention.delete_all
    puts "✓ Deleted #{figure_mentions} figure mentions, #{entity_mentions} entity mentions"

    # Step 3: Delete all article analyses
    puts ""
    puts "▶ Step 3: Delete all article analyses"
    puts "-" * 60
    analysis_count = ArticleAnalysis.count
    ArticleAnalysis.delete_all
    puts "✓ Deleted #{analysis_count} article analyses"

    puts ""
    puts "=" * 60
    puts "✓ NEWS BIAS RESET COMPLETE"
    puts "  Ready for fresh analysis with updated prompt."
    puts "  Run: bin/rails news_bias:analyze_all  (or use admin UI)"
    puts "=" * 60
  end

  desc "Backfill figures from existing quoted_sources in completed analyses"
  task backfill_mentions: :environment do
    include GracefulShutdown
    log_path = Rails.root.join("log/news_bias_backfill.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }
    def kill_file_name; "news_bias_backfill"; end

    begin
      task_start = Time.current
      log.call "=" * 60
      log.call "▶ NEWS BIAS: BACKFILL MENTIONS"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.news_bias_backfill"
      log.call "=" * 60

      # ─── Step 1: Find completed analyses with quoted_sources ───
      log.call ""
      log.call "▶ Step 1: Find completed analyses with sourcing data"
      log.call "-" * 60
      step_start = Time.current

      analyses = ArticleAnalysis.where(status: "completed")
        .where.not(sourcing_analysis: nil)
        .order(:id)
      total = analyses.count
      log.call "  #{total} completed analyses to scan"

      created_figures = 0
      created_mentions = 0
      skipped = 0
      processed = 0

      analyses.find_each do |analysis|
        break if should_stop?
        processed += 1

        sa = analysis.sourcing_analysis
        quoted_sources = sa.is_a?(Hash) ? sa["quoted_sources"] : nil
        next if quoted_sources.blank? || !quoted_sources.is_a?(Array)

        # Skip if already has figure mentions (idempotent)
        if analysis.article_figure_mentions.any?
          skipped += 1
          next
        end

        quoted_sources.each do |source|
          name = source["name"]
          next if name.blank?

          figure = Figure.find_or_create_by_name(name, affiliation: source["affiliation"])
          next unless figure

          mention = ArticleFigureMention.find_or_create_by(
            article_analysis: analysis,
            figure: figure
          ) { |m| m.role = "quoted" }

          created_figures += 1 if figure.previously_new_record?
          created_mentions += 1 if mention.previously_new_record?
        rescue => e
          log.call "  ✗ [ArticleAnalysis:#{analysis.id}] Error: #{e.class}: #{e.message}"
          log.call e.backtrace.first(3).map { |l| "      #{l}" }.join("\n")
        end

        # Log first 10, every 100th, and last
        if processed <= 10 || processed % 100 == 0 || processed == total
          elapsed = Time.current - step_start
          rate = processed > 0 ? (elapsed / processed) : 0
          remaining = (total - processed) * rate
          eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = total > 0 ? ((processed.to_f / total) * 100).round(1) : 0
          log.call "  → [#{processed}/#{total}] (#{pct}%)#{eta} [ArticleAnalysis:#{analysis.id}] figures=#{created_figures} mentions=#{created_mentions}"
        end
      end

      duration = (Time.current - step_start).round(1)
      log.call "✓ Step 1 complete (#{duration}s)"
      log.call "  Processed: #{processed}/#{total}"
      log.call "  Skipped (already had mentions): #{skipped}"
      log.call "  New figures created: #{created_figures}"
      log.call "  New mentions created: #{created_mentions}"

      if @kill_requested
        report_shutdown(processed: processed, remaining: total - processed, log_method: log)
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "=" * 60
      log.call "✓ BACKFILL COMPLETE (#{total_duration}s)"
      log.call "  Total figures in DB: #{Figure.count}"
      log.call "  Total figure mentions: #{ArticleFigureMention.count}"
      log.call "=" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Preview regex cleaner output against real corpus (read-only, no mutations)"
  task preview_clean: :environment do
    include ArticleContentCleaner

    pub_filter = ENV["PUB"]
    sample_size = ENV["SAMPLE"]&.to_i
    show_removed = ENV["SHOW_REMOVED"] == "1"
    verbose_id = ENV["ID"]&.to_i

    puts "=" * 70
    puts "▶ NEWS BIAS: PREVIEW CLEAN (read-only)"
    puts "  PUB=#{pub_filter || 'all'}  SAMPLE=#{sample_size || 'all'}  SHOW_REMOVED=#{show_removed}"
    puts "  ID=#{verbose_id}" if verbose_id
    puts "=" * 70

    scope = ContentSource.articles.where.not(raw_content: nil)
    if pub_filter
      pub = Publication.where("name ILIKE ?", "%#{pub_filter}%").first
      if pub
        scope = scope.where(publication: pub)
        puts "  Filtered to: #{pub.name}"
      else
        puts "  ✗ No publication matching '#{pub_filter}'"
        next
      end
    end

    if verbose_id
      source = ContentSource.find(verbose_id)
      raw = source.raw_content
      cleaned = clean_markdown_content(raw)
      ratio = raw.length > 0 ? (cleaned.length.to_f / raw.length * 100).round(1) : 0

      puts ""
      puts "─" * 70
      puts "  Title: #{source.title}"
      puts "  Pub: #{source.publication&.name}"
      puts "  Raw: #{raw.length} chars → Clean: #{cleaned.length} chars (#{ratio}%)"
      puts "─" * 70

      # Show what was removed
      raw_lines = raw.lines.map(&:rstrip)
      clean_lines = cleaned.lines.map(&:rstrip)
      clean_set = Set.new(clean_lines.map(&:strip).reject(&:blank?))

      removed_lines = raw_lines.select { |l| l.strip.present? && !clean_set.include?(l.strip) }
      puts ""
      puts "REMOVED LINES (#{removed_lines.count}):"
      removed_lines.first(50).each { |l| puts "  - #{l.truncate(120)}" }
      puts "  ... and #{removed_lines.count - 50} more" if removed_lines.count > 50

      puts ""
      puts "CLEANED OUTPUT (first 2000 chars):"
      puts cleaned[0..1999]
      next
    end

    articles = sample_size ? scope.order("RANDOM()").limit(sample_size) : scope.order(:id)
    total = scope.count
    processing = sample_size ? [sample_size, total].min : total
    puts "  #{total} articles with raw_content, processing #{processing}"
    puts ""

    # Per-publication stats
    pub_stats = Hash.new { |h, k| h[k] = { ratios: [], raw_lengths: [], clean_lengths: [], worst_ratio: 1.0, worst_title: "" } }
    all_ratios = []
    problematic = [] # ratio < 0.15 or > 0.95

    processed = 0
    articles.find_each do |source|
      processed += 1
      raw = source.raw_content
      next if raw.blank?

      cleaned = clean_markdown_content(raw)
      ratio = raw.length > 0 ? (cleaned.length.to_f / raw.length) : 0

      pub_name = source.publication&.name || "Unknown"
      pub_stats[pub_name][:ratios] << ratio
      pub_stats[pub_name][:raw_lengths] << raw.length
      pub_stats[pub_name][:clean_lengths] << cleaned.length
      if ratio < pub_stats[pub_name][:worst_ratio]
        pub_stats[pub_name][:worst_ratio] = ratio
        pub_stats[pub_name][:worst_title] = source.title.to_s.truncate(50)
        pub_stats[pub_name][:worst_id] = source.id
      end
      all_ratios << ratio

      if ratio < 0.15 || ratio > 0.95 || cleaned.length < 200
        problematic << {
          id: source.id,
          title: source.title.to_s.truncate(60),
          pub: pub_name,
          raw_len: raw.length,
          clean_len: cleaned.length,
          ratio: ratio
        }
      end

      if processed <= 5 || processed % 500 == 0 || processed == processing
        pct = processing > 0 ? ((processed.to_f / processing) * 100).round(1) : 0
        puts "  → [#{processed}/#{processing}] (#{pct}%) [#{source.id}] #{pub_name}: #{(ratio * 100).round(1)}%"
      end
    end

    # Summary
    puts ""
    puts "=" * 70
    puts "▶ SUMMARY"
    puts "─" * 70
    sorted_ratios = all_ratios.sort
    median = sorted_ratios[sorted_ratios.length / 2] || 0
    avg = all_ratios.any? ? (all_ratios.sum / all_ratios.length) : 0
    puts "  Articles processed: #{processed}"
    puts "  Avg clean/raw ratio: #{(avg * 100).round(1)}%"
    puts "  Median ratio: #{(median * 100).round(1)}%"
    puts "  Min ratio: #{(sorted_ratios.first.to_f * 100).round(1)}%"
    puts "  Max ratio: #{(sorted_ratios.last.to_f * 100).round(1)}%"

    # Per-publication breakdown
    puts ""
    puts "▶ PER-PUBLICATION BREAKDOWN"
    puts "─" * 70
    puts "  #{"Publication".ljust(25)} | #{"Count".rjust(5)} | #{"Avg".rjust(6)} | #{"Med".rjust(6)} | #{"Worst".rjust(6)} | Worst Article"
    puts "  #{"-" * 25}-+-#{"-" * 5}-+-#{"-" * 6}-+-#{"-" * 6}-+-#{"-" * 6}-+-#{"-" * 30}"
    pub_stats.sort_by { |_, v| -v[:ratios].length }.each do |name, stats|
      ratios = stats[:ratios].sort
      avg_r = (ratios.sum / ratios.length * 100).round(1)
      med_r = (ratios[ratios.length / 2] * 100).round(1)
      worst_r = (stats[:worst_ratio] * 100).round(1)
      puts "  #{name.truncate(25).ljust(25)} | #{ratios.length.to_s.rjust(5)} | #{avg_r.to_s.rjust(5)}% | #{med_r.to_s.rjust(5)}% | #{worst_r.to_s.rjust(5)}% | [#{stats[:worst_id]}] #{stats[:worst_title]}"
    end

    # Problematic articles
    if problematic.any?
      puts ""
      puts "▶ PROBLEMATIC ARTICLES (ratio < 15% or > 95% or clean < 200 chars)"
      puts "─" * 70
      problematic.sort_by { |p| p[:ratio] }.first(20).each do |p|
        puts "  [#{p[:id]}] #{p[:pub].truncate(15).ljust(15)} #{(p[:ratio] * 100).round(1).to_s.rjust(5)}% (#{p[:raw_len]}→#{p[:clean_len]}) #{p[:title]}"
      end
      puts "  ... and #{problematic.count - 20} more" if problematic.count > 20
    end

    puts ""
    puts "=" * 70
    puts "✓ PREVIEW COMPLETE (read-only, no changes made)"
    puts "  To inspect a specific article: ID=<id> bin/rails news_bias:preview_clean"
    puts "=" * 70
  end

  desc "Re-clean articles that have truncated clean_content (regex only, no LLM)"
  task reclean: :environment do
    include GracefulShutdown
    include ArticleContentCleaner
    log_path = Rails.root.join("log/news_bias_reclean.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }
    def kill_file_name; "news_bias_reclean"; end

    force_all = ENV["FORCE"] == "1"

    begin
      task_start = Time.current
      log.call "=" * 60
      log.call "▶ NEWS BIAS: RECLEAN"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.news_bias_reclean"
      log.call "  FORCE=#{force_all} (re-clean ALL articles, not just truncated)"
      log.call "=" * 60

      log.call ""
      log.call "▶ Step 1: Find articles to reclean"
      log.call "-" * 60
      step_start = Time.current

      scope = if force_all
        ContentSource.articles.where.not(raw_content: nil)
      else
        # Truncated: clean_content < 20% of raw_content, or clean_content is nil
        ContentSource.articles
          .where.not(raw_content: nil)
          .where("clean_content IS NULL OR LENGTH(clean_content) < LENGTH(raw_content) * 0.2")
      end

      total = scope.count
      log.call "  #{total} articles to reclean"

      processed = 0
      updated = 0
      skipped_empty = 0

      scope.find_each do |source|
        break if should_stop?
        processed += 1

        raw = source.raw_content
        next if raw.blank?

        cleaned = clean_markdown_content(raw)

        if cleaned.present?
          source.update_column(:clean_content, cleaned)
          updated += 1
        else
          skipped_empty += 1
        end

        if processed <= 10 || processed % 100 == 0 || processed == total
          elapsed = Time.current - step_start
          rate = processed > 0 ? (elapsed / processed) : 0
          remaining = (total - processed) * rate
          eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
          pct = total > 0 ? ((processed.to_f / total) * 100).round(1) : 0
          ratio = raw.length > 0 ? (cleaned.to_s.length.to_f / raw.length * 100).round(1) : 0
          log.call "  → [#{processed}/#{total}] (#{pct}%)#{eta} [ContentSource:#{source.id}] #{source.publication&.name || 'Unknown'} #{ratio}% #{source.title.to_s.truncate(40)}"
        end
      end

      if @kill_requested
        report_shutdown(processed: processed, remaining: total - processed, log_method: log)
      end

      duration = (Time.current - step_start).round(1)
      log.call "✓ Step 1 complete (#{duration}s)"
      log.call "  Processed: #{processed}/#{total}"
      log.call "  Updated: #{updated}"
      log.call "  Skipped (empty after cleaning): #{skipped_empty}"

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "=" * 60
      log.call "✓ RECLEAN COMPLETE (#{total_duration}s)"
      log.call "=" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Backfill missing author bylines from article markdown and metadata"
  task backfill_authors: :environment do
    log_path = Rails.root.join("log/news_bias_backfill_authors.log")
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
      log.call "▶ NEWS BIAS: BACKFILL AUTHORS"
      log.call "  Log file: #{log_path}"
      log.call "=" * 60

      total_fixed = 0

      Publication.where(active: true).order(:name).each do |pub|
        scope = pub.content_sources.articles
                   .where(author: pub.name)
                   .where.not(raw_content: nil)
        count = scope.count
        next if count == 0

        log.call ""
        log.call "▶ #{pub.name}: #{count} articles missing author"
        log.call "-" * 60

        fixed = 0
        # Try metadata first (sailthru.author, article:author, og:author)
        scope.find_each do |s|
          meta = s.metadata || {}
          raw_author = meta["sailthru.author"] || meta["article:author"] || meta["og:author"]
          # Skip Facebook URLs masquerading as authors
          if raw_author.present? && !raw_author.to_s.start_with?("http")
            real_author = raw_author.is_a?(Array) ? raw_author.join(", ") : raw_author
            s.update_column(:author, real_author)
            fixed += 1
            next
          end

          # Fall back to markdown byline extraction
          byline = FirecrawlService.send(:extract_byline_from_markdown, s.raw_content)
          if byline.present?
            s.update_column(:author, byline)
            fixed += 1
          end
        end

        log.call "  ✓ Fixed #{fixed}/#{count} articles"
        total_fixed += fixed
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "=" * 60
      log.call "✓ BACKFILL AUTHORS COMPLETE: #{total_fixed} fixed (#{total_duration}s)"
      log.call "=" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Re-analyze all completed articles with v2 prompts (violation_scores, figure_sentiments, topic_tags)"
  task reanalyze_v2: :environment do
    include GracefulShutdown
    log_path = Rails.root.join("log/reanalyze_v2.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }
    def kill_file_name; "reanalyze_v2"; end

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ NEWS BIAS: RE-ANALYZE V2"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.reanalyze_v2"
      log.call "═" * 60

      # Step 1: Link all writers
      log.call ""
      log.call "▶ Step 1: Link writers"
      log.call "─" * 60
      result = Writer.link_all!(logger: log)
      log.call "✓ Linked #{result[:linked]} content sources to writers (#{result[:skipped]} skipped, #{result[:denormalized]} analyses denormalized)"

      # Step 2: Reset completed analyses to pending for re-analysis
      log.call ""
      log.call "▶ Step 2: Queue re-analysis"
      log.call "─" * 60

      analyses = ArticleAnalysis.completed.where(violation_scores: {})
      total = analyses.count
      log.call "  #{total} completed analyses without v2 data"

      if total == 0
        log.call "  Nothing to re-analyze. All articles already have v2 data."
      else
        queued = 0
        analyses.find_each do |analysis|
          break if should_stop?
          queued += 1

          BulkJob.perform_later("ArticleBiasAnalysisJob", analysis.content_source_id)

          if queued <= 10 || queued % 100 == 0 || queued == total
            pct = ((queued.to_f / total) * 100).round(1)
            log.call "  → [#{queued}/#{total}] (#{pct}%) queued [ArticleAnalysis:#{analysis.id}]"
          end
        end

        log.call "✓ Queued #{queued} articles for v2 re-analysis via BulkJob (concurrency 2)"
        log.call "  Estimated time: ~#{(queued * 2.5 / 60).round} minutes"
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ RE-ANALYZE V2 COMPLETE (#{total_duration}s)"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Re-analyze completed articles to generate entity_sentiments (for articles analyzed before entity sentiment support)"
  task reanalyze_entities: :environment do
    include GracefulShutdown
    log_path = Rails.root.join("log/reanalyze_entities.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }
    def kill_file_name; "reanalyze_entities"; end

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ NEWS BIAS: RE-ANALYZE ENTITY SENTIMENTS"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.reanalyze_entities"
      log.call "═" * 60

      analyses = ArticleAnalysis.completed.where(entity_sentiments: nil)
      total = analyses.count
      log.call "  #{total} completed analyses without entity_sentiments"

      if total == 0
        log.call "  Nothing to re-analyze. All articles already have entity sentiment data."
      else
        queued = 0
        analyses.find_each do |analysis|
          break if should_stop?
          queued += 1

          BulkJob.perform_later("ArticleBiasAnalysisJob", analysis.content_source_id)

          if queued <= 10 || queued % 100 == 0 || queued == total
            pct = ((queued.to_f / total) * 100).round(1)
            log.call "  → [#{queued}/#{total}] (#{pct}%) queued [ArticleAnalysis:#{analysis.id}] #{analysis.content_source&.title.to_s.truncate(50)}"
          end
        end

        log.call "✓ Queued #{queued} articles for entity sentiment re-analysis via BulkJob (concurrency 2)"
        log.call "  Estimated time: ~#{(queued * 2.5 / 60).round} minutes"
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ RE-ANALYZE ENTITY SENTIMENTS COMPLETE (#{total_duration}s)"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Regenerate AI insights for all publications with 20+ analyzed articles"
  task regenerate_insights: :environment do
    puts "=" * 60
    puts "▶ NEWS BIAS: REGENERATE INSIGHTS"
    puts "=" * 60

    pubs = Publication.joins(:article_analyses)
      .merge(ArticleAnalysis.completed)
      .group("publications.id")
      .having("COUNT(*) >= ?", PublicationInsightService::MIN_ARTICLES)
    count = 0
    pubs.each do |pub|
      BulkJob.perform_later("PublicationInsightJob", pub.id)
      count += 1
      puts "  Queued: #{pub.name}"
    end

    puts ""
    puts "✓ #{count} publications queued for insight generation."
    puts "=" * 60
  end

  desc "Link blog posts to Garry's List publication and queue bias analysis"
  task analyze_blog_posts: :environment do
    puts "=" * 60
    puts "▶ NEWS BIAS: ANALYZE BLOG POSTS"
    puts "=" * 60

    pub = Publication.find_or_create_by!(slug: "garryslist") do |p|
      p.name = "Garry's List"
      p.root_url = "https://garryslist.org/posts"
      p.source_type = "blog_post"
      p.active = true
    end
    puts "  Publication: #{pub.name} (id: #{pub.id})"

    linked = ContentSource.where(source_type: "blog_post", publication_id: nil)
      .update_all(publication_id: pub.id)
    puts "  Linked #{linked} unlinked blog posts" if linked > 0

    unanalyzed = ContentSource.where(publication_id: pub.id)
      .where.not(id: ArticleAnalysis.select(:content_source_id))
      .where.not(raw_content: [nil, ""])
    total = unanalyzed.count
    puts "  #{total} blog posts need analysis"

    unanalyzed.find_each.with_index do |source, i|
      BulkJob.perform_later("ArticleBiasAnalysisJob", source.id)
      puts "  → [#{i + 1}/#{total}] Queued: #{source.title.to_s.truncate(60)}" if i < 10 || (i + 1) == total
    end

    puts "✓ Queued #{total} blog posts for bias analysis"
    puts "=" * 60
  end

  desc "Re-sync blog posts via BlogPostRagService then re-queue analysis"
  task resync_blog_posts: :environment do
    puts "=" * 60
    puts "▶ NEWS BIAS: RESYNC BLOG POSTS"
    puts "=" * 60

    posts = Post.where(status: "published")
    total = posts.count
    puts "  #{total} published posts to re-sync"
    puts ""

    synced = 0
    posts.find_each.with_index do |post, i|
      result = BlogPostRagService.new(post).sync(force_rebuild: true)
      synced += 1 if result == :synced
      if i < 10 || (i + 1) == total || (i + 1) % 50 == 0
        puts "  → [#{i + 1}/#{total}] #{result} — #{post.title.to_s.truncate(60)}"
      end
    end
    puts "✓ Synced #{synced}/#{total} posts"
    puts ""

    # Reset unworthy/failed blog_post analyses so they get re-analyzed
    blog_source_ids = ContentSource.where(source_type: "blog_post").select(:id)
    reset_count = ArticleAnalysis
      .where(content_source_id: blog_source_ids)
      .where(status: %w[unworthy failed])
      .update_all(status: "pending", last_error: nil)
    puts "  Reset #{reset_count} unworthy/failed analyses to pending"

    # Queue analysis for all blog_post sources with content
    sources = ContentSource.where(source_type: "blog_post")
      .where.not(raw_content: [nil, ""])
    queued = 0
    sources.find_each do |source|
      BulkJob.perform_later("ArticleBiasAnalysisJob", source.id)
      queued += 1
    end
    puts "  Queued #{queued} blog posts for re-analysis"
    puts "=" * 60
  end

  desc "Convert failed analyses with content errors to unworthy status"
  task backfill_unworthy: :environment do
    puts "=" * 60
    puts "▶ NEWS BIAS: BACKFILL UNWORTHY"
    puts "=" * 60

    count = ArticleAnalysis.where(status: "failed")
      .where("last_error LIKE ? OR last_error LIKE ?", "Content too short%", "No content%")
      .update_all(status: "unworthy")

    puts "✓ Converted #{count} failed analyses to unworthy"
    puts ""
    puts "  Remaining failed: #{ArticleAnalysis.where(status: 'failed').count}"
    puts "  Total unworthy:   #{ArticleAnalysis.where(status: 'unworthy').count}"
    puts "=" * 60
  end

  desc "Queue analysis for all content sources with content (uses v3 routing: news/commentary/dual). DEV_MODE=1 for 10 per publication."
  task analyze_all: :environment do
    dev_mode = ENV["DEV_MODE"] == "1"
    per_pub_limit = dev_mode ? 10 : nil

    puts "=" * 60
    puts "▶ NEWS BIAS: ANALYZE ALL (v3 with commentary routing)"
    puts "  MODE: #{dev_mode ? "DEV (#{per_pub_limit} per publication)" : "FULL"}"
    puts "=" * 60

    # Blog posts use ai_readable_content which reads from raw_content or
    # falls back to Post#body — no Firecrawl needed, no special sync step.

    already_analyzed = ArticleAnalysis.select(:content_source_id)
    queued = 0

    Publication.where(active: true).order(:name).each do |pub|
      scope = pub.content_sources
        .where.not(raw_content: [nil, ""])
        .where.not(id: already_analyzed)
      scope = scope.limit(per_pub_limit) if per_pub_limit
      count = scope.count
      next if count == 0

      puts ""
      puts "  ▶ #{pub.name} (#{pub.outlet_mode}): #{count} articles"

      scope.find_each do |source|
        BulkJob.perform_later("ArticleBiasAnalysisJob", source.id)
        queued += 1
        puts "    → #{source.title.to_s.truncate(60)}"
      end
    end

    puts ""
    puts "✓ Queued #{queued} articles via BulkJob (concurrency 2)"
    puts "  Estimated time: ~#{(queued * 2.5 / 60).round} minutes"
    puts "=" * 60
  end
end
