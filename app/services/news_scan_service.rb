# Orchestrates the 2-phase Story Finder pipeline:
#
#   Phase 1: EXA SEARCH
#   ┌──────────────────────────────────────────────────┐
#   │ For each active channel (sequential, EXA_DELAY): │
#   │  1. Build query via channel.exa_search_query     │
#   │  2. Exa search: category=news, num=20, 3 days     │
#   │  3. Dedupe vs last 7 days of articles            │
#   │  4. Create NewsScanArticle records               │
#   └──────────────────────────────────────────────────┘
#                        │
#                        ▼
#   Phase 2: SONNET BRIEFING (per channel with 3+ new articles)
#   ┌──────────────────────────────────────────────────┐
#   │ For each qualifying channel:                     │
#   │  1. Inject channel context (summary, posts, etc.)│
#   │  2. Sonnet tool_use → produce_briefing           │
#   │  3. Create NewsScanCluster records               │
#   │  4. Auto-dismiss clusters with score < 40        │
#   └──────────────────────────────────────────────────┘
#                        │
#                        ▼
#              NewsScan.status → complete
#
# Error handling: per-channel errors are rescued and logged.
# The scan is "complete" with partial results — "failed" only if
# the entire pipeline crashes.
#
# Usage:
#   NewsScanService.new(verbose: true).run!
#   NewsScanService.new(verbose: true).run_for_channel!(channel)
#   NewsScanService.new(verbose: true).run_for_story!(story)
#
class NewsScanService
  include VerboseLogging

  MIN_ARTICLES_FOR_CLUSTERING = 3
  DEFAULT_EXA_DELAY = 0.5  # seconds between Exa calls

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
    @exa = ExaService.new(verbose: verbose)
    @clustering = NewsScanClusteringService.new(verbose: verbose)
  end

  # Run the full pipeline for all active real channels.
  def run!
    scan = NewsScan.create!
    channels = Channel.active.real.to_a

    log "═" * 60
    log "▶ NEWS SCAN ##{scan.id}"
    log "  #{channels.length} active channels"
    log "═" * 60

    begin
      scan.searching!

      # Phase 1: Exa search per channel
      articles_by_channel = phase_1_search(scan, channels)

      scan.clustering!
      scan.update!(channel_count: channels.length)

      # Phase 2: Sonnet briefing per qualifying channel
      phase_2_cluster(scan, articles_by_channel)

      scan.complete!

      log ""
      log "═" * 60
      log "✓ NEWS SCAN ##{scan.id} COMPLETE"
      log "  #{scan.article_count} articles, #{scan.cluster_count} clusters"
      log "  Duration: #{scan.duration_ms}ms"
      log "═" * 60

      scan
    rescue => e
      scan.failed!(e.message)
      log "✗ NEWS SCAN ##{scan.id} FAILED: #{e.class}: #{e.message}"
      raise
    end
  end

  # Run for a single channel (useful for manual triggers and testing).
  # Pass scan: to reuse a pre-created NewsScan (for async job pattern).
  def run_for_channel!(channel, scan: nil)
    scan ||= NewsScan.create!

    log "═" * 60
    log "▶ NEWS SCAN ##{scan.id} (single channel: #{channel.display_name})"
    log "═" * 60

    begin
      scan.searching!

      articles = search_channel(scan, channel)

      scan.clustering!
      scan.update!(channel_count: 1)

      if articles.length >= MIN_ARTICLES_FOR_CLUSTERING
        cluster_channel(scan, channel, articles)
      else
        log "  ⊘ #{channel.display_name}: #{articles.length} articles (need #{MIN_ARTICLES_FOR_CLUSTERING}+ for clustering)"
      end

      scan.complete!

      log ""
      log "✓ NEWS SCAN ##{scan.id} COMPLETE — #{scan.article_count} articles, #{scan.cluster_count} clusters"

      scan
    rescue => e
      scan.failed!(e.message)
      raise
    end
  end

  # Run story-targeted search: Exa search by story title, cluster by story relevance.
  # Pass scan: to reuse a pre-created NewsScan (for async job pattern).
  def run_for_story!(story, scan: nil)
    scan ||= NewsScan.create!(story: story)

    log "═" * 60
    log "▶ NEWS SCAN ##{scan.id} (story: #{story.title.truncate(40)})"
    log "═" * 60

    begin
      scan.searching!

      articles = search_story(scan, story)

      scan.clustering!
      scan.update!(channel_count: 0)

      if articles.length >= MIN_ARTICLES_FOR_CLUSTERING
        @clustering.cluster_for_story!(news_scan: scan, story: story, articles: articles)
      else
        log "  ⊘ #{story.title.truncate(40)}: #{articles.length} articles (need #{MIN_ARTICLES_FOR_CLUSTERING}+ for clustering)"
      end

      scan.complete!

      log ""
      log "✓ NEWS SCAN ##{scan.id} COMPLETE — #{scan.article_count} articles, #{scan.cluster_count} clusters"

      scan
    rescue => e
      scan.failed!(e.message)
      raise
    end
  end

  private

  def exa_delay
    ENV.fetch("EXA_DELAY", DEFAULT_EXA_DELAY).to_f
  end

  # ─────────────────────────────────────────────────────────
  # Phase 1: Search each channel via Exa, dedup, persist
  # ─────────────────────────────────────────────────────────
  def phase_1_search(scan, channels)
    log ""
    log "▶ Phase 1: Exa Search"
    log "─" * 60

    articles_by_channel = {}

    channels.each_with_index do |channel, idx|
      begin
        articles = search_channel(scan, channel)
        articles_by_channel[channel.id] = articles if articles.any?

        # Delay between channels to be nice to Exa API
        sleep(exa_delay) if idx < channels.length - 1
      rescue ExaService::Error => e
        log "  ✗ #{channel.display_name}: #{e.class.name.demodulize} — #{e.message}"
        scan.append_error("#{channel.display_name}: #{e.message}")
      end
    end

    total_articles = articles_by_channel.values.sum(&:length)
    log ""
    log "✓ Phase 1 complete: #{total_articles} new articles across #{articles_by_channel.length} channels"

    articles_by_channel
  end

  def search_channel(scan, channel)
    query = channel.exa_search_query
    log "  → #{channel.display_name}: #{query.truncate(80)}"

    results = @exa.search(
      query: query,
      num_results: 20,
      category: "news",
      start_date: 3.days.ago
    )

    articles = []
    results.each do |result|
      next if result[:url].blank?
      next if NewsScanArticle.url_seen_recently?(result[:url])

      article = scan.news_scan_articles.create!(
        channel: channel,
        url: result[:url],
        title: result[:title],
        author: result[:author],
        published_date: result[:published_date],
        image_url: result[:image],
        exa_summary: result[:summary],
        exa_text: result[:text]
      )
      articles << article
    rescue ActiveRecord::RecordNotUnique
      # URL already exists in this scan (duplicate in Exa results)
      next
    end

    # Captain supplement: search newspaper archives for this channel
    captain_added = 0
    if CaptainService.available? && CaptainService.within_daily_limit?
      begin
        optimized_query = CaptainQueryOptimizer.optimize_with_llm(query)
        captain_result = CaptainService.search_all(
          optimized_query,
          limit_per_dataset: (AppConstants.captain[:news_scan_limit_per_dataset] || 2),
          caller_name: "news_scan",
          caller_context: "news_scan_#{scan.id}/#{channel.slug}",
          metadata: { pre_optimization_query: query }
        )
        captain_result[:results].each do |r|
          next if r[:url].blank?
          next if NewsScanArticle.url_seen_recently?(r[:url])
          next if articles.any? { |a| a.url == r[:url] }

          article = scan.news_scan_articles.create!(
            channel: channel,
            url: r[:url],
            title: r[:title],
            author: nil,
            published_date: r[:date],
            exa_summary: r[:snippet],
            exa_text: nil
          )
          articles << article
          captain_added += 1
        rescue ActiveRecord::RecordNotUnique
          next
        end
      rescue CaptainService::Error => e
        indent { log "Captain supplement failed: #{e.message}" }
      end
    end

    indent do
      captain_note = captain_added > 0 ? " + #{captain_added} Captain" : ""
      log "#{channel.display_name}: #{results.length} Exa#{captain_note} → #{articles.length} new articles"
    end

    articles
  end

  # ─────────────────────────────────────────────────────────
  # Story-targeted search: Exa search by story title
  # ─────────────────────────────────────────────────────────
  def search_story(scan, story)
    query = story.exa_search_query
    log "  → Story: #{query.truncate(80)}"

    results = @exa.search(
      query: query,
      num_results: 20,
      category: "news",
      start_date: 3.days.ago
    )

    articles = []
    results.each do |result|
      next if result[:url].blank?
      next if NewsScanArticle.url_seen_recently?(result[:url])

      article = scan.news_scan_articles.create!(
        story: story,
        url: result[:url],
        title: result[:title],
        author: result[:author],
        published_date: result[:published_date],
        image_url: result[:image],
        exa_summary: result[:summary],
        exa_text: result[:text]
      )
      articles << article
    rescue ActiveRecord::RecordNotUnique
      next
    end

    # Captain supplement for story search
    captain_added = 0
    if CaptainService.available? && CaptainService.within_daily_limit?
      begin
        optimized_query = CaptainQueryOptimizer.optimize_with_llm(query)
        captain_result = CaptainService.search_all(
          optimized_query,
          limit_per_dataset: (AppConstants.captain[:news_scan_limit_per_dataset] || 2),
          caller_name: "news_scan",
          caller_context: "news_scan_#{scan.id}/story_#{story.id}",
          metadata: { pre_optimization_query: query }
        )
        captain_result[:results].each do |r|
          next if r[:url].blank?
          next if NewsScanArticle.url_seen_recently?(r[:url])
          next if articles.any? { |a| a.url == r[:url] }

          article = scan.news_scan_articles.create!(
            story: story,
            url: r[:url],
            title: r[:title],
            author: nil,
            published_date: r[:date],
            exa_summary: r[:snippet],
            exa_text: nil
          )
          articles << article
          captain_added += 1
        rescue ActiveRecord::RecordNotUnique
          next
        end
      rescue CaptainService::Error => e
        indent { log "Captain supplement failed: #{e.message}" }
      end
    end

    indent do
      captain_note = captain_added > 0 ? " + #{captain_added} Captain" : ""
      log "Story '#{story.title.truncate(30)}': #{results.length} Exa#{captain_note} → #{articles.length} new articles"
    end

    articles
  end

  # ─────────────────────────────────────────────────────────
  # Phase 2: Cluster channels with 3+ articles via Sonnet
  # ─────────────────────────────────────────────────────────
  def phase_2_cluster(scan, articles_by_channel)
    qualifying = articles_by_channel.select { |_, articles| articles.length >= MIN_ARTICLES_FOR_CLUSTERING }

    log ""
    log "▶ Phase 2: Sonnet Briefing"
    log "─" * 60
    log "  #{qualifying.length} channels qualify (#{MIN_ARTICLES_FOR_CLUSTERING}+ articles)"

    qualifying.each do |channel_id, articles|
      channel = Channel.find(channel_id)
      begin
        cluster_channel(scan, channel, articles)
      rescue => e
        log "  ✗ #{channel.display_name} clustering failed: #{e.class}: #{e.message}"
        scan.append_error("Clustering #{channel.display_name}: #{e.message}")
      end
    end
  end

  def cluster_channel(scan, channel, articles)
    @clustering.cluster!(
      news_scan: scan,
      channel: channel,
      articles: articles
    )
  end
end
