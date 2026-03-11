# frozen_string_literal: true

# Searches for supplementary sources using 3 providers in parallel,
# then clusters with Groq (Llama 3.3 70B, ~1.2s) for editorial synthesis.
#
# Two modes:
#   1. Instance mode (post-aware): PostSourceFinderService.new(post).search!(query:)
#      Uses post context (title, TLDR, channels, existing URLs) in Perplexity prompt.
#
#   2. Standalone mode (no post): PostSourceFinderService.search_and_cluster(query:)
#      Searches without post context. Used by ArticleIdeaEnrichmentJob.
#
# Pipeline (parallel, P50 ~4.2s total, first results visible ~2s):
#
#   ┌─────────────────── PROGRESSIVE PIPELINE ────────────────────┐
#   │                                                              │
#   │  Phase 1: Parallel search (wall time = max provider)        │
#   │  ┌─────────────────┐                                        │
#   │  │ Perplexity Sonar│──▶ metadata ──▶ partial cache write    │
#   │  │ ~3-5s           │               (status: "partial")      │
#   │  ├─────────────────┤                                        │
#   │  │ Exa (WebSearch) │──────────────▶ partial cache write     │
#   │  │ ~2-4s (cached:  │               (status: "partial")      │
#   │  │  <100ms)        │                                        │
#   │  ├─────────────────┤                                        │
#   │  │ Captain search  │──────────────▶ partial cache write     │
#   │  │ ~2-3s           │               (status: "partial")      │
#   │  └─────────────────┘                                        │
#   │       ▲ all parallel ▲                                      │
#   │                                                              │
#   │  Phase 2: Groq clustering (after all resolve or timeout)    │
#   │  ┌──────────────────────────┐                               │
#   │  │ GroqClusterService       │                               │
#   │  │ Llama 3.3 70B            │──▶ final result               │
#   │  │ ~1.2-1.5s (retry once)   │    (status: "complete")       │
#   │  │ Uses ClusterBriefingTool │                               │
#   │  │ schema (OpenAI format)   │                               │
#   │  └──────────────────────────┘                               │
#   │                                                              │
#   │  Fallback: If Groq fails → "complete" with flat clusters    │
#   └──────────────────────────────────────────────────────────────┘
#
# Returns ephemeral data (no DB persistence) for display in admin UI.
# Results written to Rails.cache by PostSourceSearchJob for polling.
#
class PostSourceFinderService
  include VerboseLogging

  PROVIDER_TIMEOUT = 10  # per-provider hard timeout (seconds)
  GROQ_ENABLED = true    # feature constant for easy disable

  # Standalone search without post context.
  # Used by ArticleIdeaEnrichmentJob.
  def self.search_and_cluster(query:, verbose: false)
    new(nil, verbose: verbose).search!(query: query)
  end

  def initialize(post, verbose: false)
    @post = post
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Search for supplementary sources and assemble into clusters.
  # Returns { clusters: Array<Hash>, query: String, article_count: Integer, source_counts: Hash }
  def search!(query:)
    log "[PostSourceFinderService] query=#{query.truncate(80)}"

    # Phase 1: Parallel search (all 3 providers)
    articles_by_provider = search_all_providers(query)

    # Phase 2: Groq clustering (best-effort)
    all_articles = articles_by_provider.values.flatten
    groq_clusters = nil

    if GROQ_ENABLED && all_articles.any?
      groq_clusters = GroqClusterService.new(verbose: @verbose)
        .cluster!(query: query, articles: all_articles)
    end

    # Assemble final result
    clusters = if groq_clusters&.any?
      enrich_groq_clusters(groq_clusters, all_articles)
    else
      build_flat_clusters(articles_by_provider)
    end

    assemble_result(query, clusters, articles_by_provider)
  end

  # Progressive search: yields partial results as each provider finishes.
  # Falls back to search! if no block given.
  def search_progressive!(query:, &on_progress)
    return search!(query: query) unless block_given?

    log "[PostSourceFinderService] progressive query=#{query.truncate(80)}"

    articles_by_provider = {}
    seen_urls = Set.new

    # Launch all 3 providers
    futures = launch_provider_futures(query)
    total = futures.size
    resolved = 0

    # Collect results in completion order (not declaration order) for true
    # progressive rendering — fastest provider shows results first.
    # Queue consumer is single-threaded so no mutex needed.
    completed = Queue.new
    futures.each do |provider, future|
      future.then { |result| completed << [provider, result, nil] }
            .rescue { |e| completed << [provider, nil, e] }
    end

    total.times do
      provider, result, error = completed.pop
      should_notify = false

      if error
        Rails.logger.warn("[PostSourceFinderService] #{provider} failed: #{error.class}: #{error.message}")
        resolved += 1
        should_notify = resolved >= total
      else
        provider_articles = extract_provider_articles(provider, result, seen_urls)
        articles_by_provider[provider] = provider_articles
        seen_urls.merge(provider_articles.filter_map { |a| self.class.normalize_url(a[:url]) })
        resolved += 1
        should_notify = provider_articles.any? || resolved >= total
      end

      if should_notify
        flat_clusters = build_flat_clusters(articles_by_provider)
        on_progress.call(
          assemble_result(query, flat_clusters, articles_by_provider),
          resolved, total
        )
      end
    end

    # Phase 2: Groq clustering (best-effort)
    all_articles = articles_by_provider.values.flatten
    groq_clusters = nil

    if GROQ_ENABLED && all_articles.any?
      groq_clusters = GroqClusterService.new(verbose: @verbose)
        .cluster!(query: query, articles: all_articles)
    end

    clusters = if groq_clusters&.any?
      enrich_groq_clusters(groq_clusters, all_articles)
    else
      build_flat_clusters(articles_by_provider)
    end

    assemble_result(query, clusters, articles_by_provider)
  end

  # Normalize a URL to domain + path for dedup comparison.
  def self.normalize_url(url)
    return nil if url.blank?
    uri = URI.parse(url.to_s.strip)
    return nil unless uri.host
    host = uri.host.downcase.sub(/\Awww\./, "")
    path = uri.path.chomp("/")
    "#{host}#{path}"
  rescue URI::InvalidURIError
    nil
  end

  private

  # Launch all 3 providers as concurrent futures.
  def launch_provider_futures(query)
    futures = {}
    futures[:perplexity] = Concurrent::Promises.future { search_perplexity(query) }
    futures[:exa] = Concurrent::Promises.future { search_exa(query) }
    futures[:captain] = Concurrent::Promises.future { fetch_captain_results(query) }
    futures
  end

  # Run all 3 providers in parallel (non-progressive).
  def search_all_providers(query)
    futures = launch_provider_futures(query)
    seen_urls = Set.new
    articles_by_provider = {}

    futures.each do |provider, future|
      begin
        result = future.value!(PROVIDER_TIMEOUT)
        provider_articles = extract_provider_articles(provider, result, seen_urls)
        articles_by_provider[provider] = provider_articles
        seen_urls.merge(provider_articles.filter_map { |a| self.class.normalize_url(a[:url]) })
      rescue StandardError => e
        Rails.logger.warn("[PostSourceFinderService] #{provider} failed: #{e.class}: #{e.message}")
      end
    end

    counts = articles_by_provider.map { |k, v| "#{k}: #{v.size}" }.join(", ")
    log "[PostSourceFinderService] #{counts}"

    articles_by_provider
  end

  # --- Provider search methods ---

  def search_perplexity(query)
    result = PerplexityService.search_for_sources(query, post_context: build_post_context)
    metadata = result[:citations].any? ? UrlMetadataService.fetch(result[:citations]) : {}
    { result: result, metadata: metadata }
  end

  def search_exa(query)
    return [] unless WebSearchService.available?
    exa_result = WebSearchService.search(query, num_results: 5, category: "news",
      start_date: 30.days.ago.to_date.iso8601)
    exa_result[:results]
  rescue WebSearchService::Error, WebSearchService::RateLimitError => e
    log "[PostSourceFinderService] Exa failed: #{e.message}"
    []
  end

  def fetch_captain_results(query)
    return [] unless CaptainService.available?

    optimized_query = CaptainQueryOptimizer.optimize_with_llm(query)
    captain = CaptainService.search_all(optimized_query, limit_per_dataset: 2,
      caller_name: "post_source_finder", caller_context: @post ? "post_#{@post.id}" : "standalone",
      metadata: { pre_optimization_query: query })

    captain[:results].map do |r|
      { title: r[:title], url: r[:url], date: r[:date], snippet: r[:snippet], source: "captain" }
    end
  rescue CaptainService::Error => e
    log "[PostSourceFinderService] Captain failed: #{e.message}"
    []
  end

  # --- Article extraction ---

  # Normalize provider-specific output into common article shape, deduping by URL.
  def extract_provider_articles(provider, result, seen_urls)
    articles = case provider
    when :perplexity
      perp_result = result[:result]
      metadata = result[:metadata] || {}
      perp_result[:citations].map do |url|
        meta = metadata[url] || {}
        {
          title: meta[:title] || domain_for(url),
          url: url,
          date: nil,
          snippet: nil,
          score: nil,
          editorial_brief: perp_result[:answer],
          source: "perplexity"
        }
      end
    when :exa
      Array(result).map do |r|
        {
          title: r[:title],
          url: r[:url],
          date: r[:published_date],
          snippet: r[:content].to_s.truncate(500),
          score: r[:score],
          source: "exa"
        }
      end
    when :captain
      Array(result).map do |r|
        {
          title: r[:title],
          url: r[:url],
          date: r[:date],
          snippet: r[:snippet],
          score: nil,
          source: "captain"
        }
      end
    else
      []
    end

    # Dedup by normalized URL
    articles.reject do |a|
      normalized = self.class.normalize_url(a[:url])
      normalized.nil? || seen_urls.include?(normalized)
    end
  end

  # --- Cluster building ---

  PROVIDER_CONFIG = {
    perplexity: { headline: "Web Sources", label: "web", score: 80 },
    exa: { headline: "Search Results", label: "search", score: 75 },
    captain: { headline: "Newspaper Archives", label: "newspapers", score: 70 }
  }.freeze

  # Build flat clusters grouped by provider (used before/without Groq clustering).
  def build_flat_clusters(articles_by_provider)
    clusters = []

    PROVIDER_CONFIG.each do |provider, config|
      articles = articles_by_provider[provider]
      next unless articles&.any?

      clusters << {
        "headline" => config[:headline],
        "label" => config[:label],
        "worthiness_score" => config[:score],
        "evidence_preview" => articles.map { |a|
          { "title" => a[:title], "url" => a[:url], "date" => a[:date].to_s.presence,
            "key_quote" => a[:snippet], "source" => a[:source] || provider.to_s }
        },
        "editorial_brief" => articles.first&.dig(:editorial_brief) || "#{articles.size} #{config[:label]} results found for this topic.",
        "why_interesting" => "#{articles.size} results from #{config[:label]}"
      }
    end

    clusters
  end

  # Enrich Groq clusters with full article data (URLs, titles, dates).
  # Groq returns article_ids (1-indexed) — map those back to actual articles.
  def enrich_groq_clusters(groq_clusters, all_articles)
    groq_clusters.map do |cluster|
      article_ids = cluster["article_ids"] || []
      evidence = article_ids.filter_map do |id|
        article = all_articles[id.to_i - 1]
        next unless article
        { "title" => article[:title], "url" => article[:url],
          "date" => article[:date].to_s.presence, "key_quote" => article[:snippet],
          "source" => article[:source] }
      end

      # If Groq returned evidence_preview, merge with article data
      groq_evidence = cluster["evidence_preview"] || []
      if evidence.empty? && groq_evidence.any?
        evidence = groq_evidence
      end

      cluster.merge("evidence_preview" => evidence)
    end
  end

  # --- Result assembly ---

  def assemble_result(query, clusters, articles_by_provider)
    total = articles_by_provider.values.sum(&:size)
    {
      clusters: clusters,
      query: query,
      article_count: total,
      source_counts: {
        perplexity: articles_by_provider[:perplexity]&.size || 0,
        exa: articles_by_provider[:exa]&.size || 0,
        captain: articles_by_provider[:captain]&.size || 0
      }
    }
  end

  # --- Helpers ---

  def build_post_context
    return nil unless @post

    parts = []
    parts << "POST TITLE: #{@post.title}" if @post.title.present?
    parts << "TLDR: #{@post.tldr}" if @post.tldr.present?

    if @post.respond_to?(:channels) && @post.channels.any?
      parts << "TOPICS: #{@post.channels.pluck(:name).join(', ')}"
    end

    existing_urls = @post.content_bundle&.content_sources&.pluck(:source_url)&.first(20)
    if existing_urls&.any?
      parts << "EXISTING SOURCES (do NOT duplicate these):\n#{existing_urls.map { |u| "- #{u}" }.join("\n")}"
    end

    parts.join("\n")
  end

  def domain_for(url)
    URI.parse(url).host&.sub(/\Awww\./, "") || url
  rescue URI::InvalidURIError
    url
  end
end
