# Searches for supplementary sources for an existing post using Exa,
# then clusters results via Haiku LLM into scored story pitches.
# Returns ephemeral data (no DB persistence) for display in the admin UI.
#
# Two modes:
#   1. Instance mode (post-aware): PostSourceFinderService.new(post).search!(query:)
#      Uses post context (title, body, channels, existing URLs) in clustering prompt.
#
#   2. Standalone mode (no post): PostSourceFinderService.search_and_cluster(query:)
#      Clusters sources for a topic query without post context.
#      Used by ArticleIdeaEnrichmentJob to pre-compute sources before a post exists.
#
# Data flow:
#   PostSourceSearchJob → [this service]
#     → ExaService.search(query from admin textarea, all content types, no date limit)
#     → call_clustering_llm (from ClusterBriefingTool concern)
#       LLM prompt context: title, tldr, body excerpt (2000 chars, embeds stripped),
#                           channel names, existing source URLs, candidate articles
#     → returns { clusters: [...], query:, article_count: }
#
# Unlike NewsScanClusteringService, this service does NOT persist results.
# Results are ephemeral — written to Rails.cache by the job for polling.
#
class PostSourceFinderService
  include VerboseLogging
  include ClusterBriefingTool

  MIN_ARTICLES_FOR_CLUSTERING = 3

  # Standalone search + cluster without post context.
  # Used by ArticleIdeaEnrichmentJob to pre-compute sources for article ideas.
  # Returns { clusters: Array<Hash>, query: String, article_count: Integer }
  def self.search_and_cluster(query:, verbose: false)
    service = allocate
    service.instance_variable_set(:@exa, ExaService.new(verbose: verbose))
    service.instance_variable_set(:@llm, LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)))
    service.instance_variable_set(:@verbose, verbose)
    service.verbose_logging = verbose
    service.send(:standalone_search!, query: query)
  end

  def initialize(post, verbose: false)
    @post = post
    @exa = ExaService.new(verbose: verbose)
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Search for supplementary sources and cluster them.
  # Returns { clusters: Array<Hash>, query: String, article_count: Integer }
  #
  # Each cluster hash: { headline, angle, why_interesting, worthiness_score,
  #                       evidence_preview: [{title, url, date, key_quote}],
  #                       editorial_brief }
  def search!(query:)
    log "[PostSourceFinderService].search! - post=#{@post.id}, query=#{query.truncate(80)}"

    articles = @exa.search(
      query: query,
      num_results: 10,
      contents: { summary: { query: query } }
    )

    log "[PostSourceFinderService].search! - Exa returned #{articles.length} articles"

    # Tag Exa articles with source
    articles.each { |a| a[:source] = "exa" }

    # Supplement with Captain newspaper archives (all 9 outlets)
    captain_count = 0
    if CaptainService.available?
      begin
        optimized_query = CaptainQueryOptimizer.optimize(query)
        captain = CaptainService.search_all(optimized_query, limit_per_dataset: 2,
          caller_name: "post_source_finder", caller_context: "post_#{@post.id}")
        captain[:results].each do |r|
          articles << { title: r[:title], url: r[:url], published_date: r[:date],
                        summary: r[:snippet], author: nil, image: nil, source: "captain" }
        end
        captain_count = captain[:results].length
        log "[PostSourceFinderService].search! - Captain added #{captain_count} articles"
      rescue CaptainService::Error => e
        log "[PostSourceFinderService].search! - Captain supplement failed: #{e.message}"
      end
    end

    if articles.length < MIN_ARTICLES_FOR_CLUSTERING
      log "[PostSourceFinderService].search! - too few articles for clustering (#{articles.length} < #{MIN_ARTICLES_FOR_CLUSTERING})"
      return { clusters: [], query: query, article_count: articles.length, source_counts: { exa: articles.count { |a| a[:source] == "exa" }, captain: captain_count } }
    end

    prompt = build_prompt(articles)
    clusters_data = call_clustering_llm(prompt: prompt, max_tokens: 4096)

    clusters = if clusters_data
      normalize_clusters(clusters_data, articles)
    else
      []
    end

    exa_count = articles.count { |a| a[:source] == "exa" }
    { clusters: clusters, query: query, article_count: articles.length, source_counts: { exa: exa_count, captain: captain_count } }
  end

  # Normalize a URL to domain + path for dedup comparison.
  # Returns nil for malformed URLs.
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

  def normalize_clusters(clusters_data, articles)
    # Build URL → source lookup for hybrid source recovery
    @article_source_map = articles.each_with_object({}) do |a, map|
      map[a[:url].to_s.strip] = a[:source].to_s if a[:url].present?
    end

    clusters_data.filter_map do |data|
      data = data.is_a?(Hash) ? data.with_indifferent_access : data.to_h.with_indifferent_access

      headline = data[:headline].to_s.strip
      next if headline.blank?

      score = data[:worthiness_score].to_i.clamp(0, 100)

      {
        headline: headline,
        angle: data[:angle].to_s.strip.presence,
        why_interesting: data[:why_interesting].to_s.strip.presence,
        worthiness_score: score,
        evidence_preview: normalize_evidence(data[:evidence_preview]),
        editorial_brief: data[:editorial_brief].to_s.strip.presence
      }
    end
  end

  def normalize_evidence(evidence_data)
    Array(evidence_data).filter_map do |ev|
      ev = ev.is_a?(Hash) ? ev.with_indifferent_access : ev.to_h.with_indifferent_access
      next unless ev[:url].present?

      url = ev[:url].to_s.strip

      # Hybrid source recovery: try LLM's source field first, fall back to URL-matching
      source = ev[:source].to_s.strip.presence || @article_source_map&.dig(url)

      {
        title: ev[:title].to_s.strip,
        url: url,
        date: ev[:date].to_s.strip.presence,
        key_quote: ev[:key_quote].to_s.strip.presence,
        source: source
      }
    end
  end

  # Prompt context fed to clustering LLM:
  #   title, tldr, body excerpt (plain text, 2000 chars),
  #   channel names, existing source URLs, candidate articles
  def build_prompt(articles)
    existing_urls = (@post.content_bundle&.content_sources&.pluck(:source_url) || []).first(20)
    existing_urls_text = if existing_urls.any?
      "EXISTING SOURCES (do NOT include these — the post already uses them):\n" +
        existing_urls.map { |u| "- #{u}" }.join("\n")
    else
      ""
    end

    excerpt = body_excerpt
    body_text = excerpt.present? ? "BODY EXCERPT (what the post currently covers):\n#{excerpt}" : ""

    channel_names = @post.channels.pluck(:name) if @post.respond_to?(:channels)
    topics_text = channel_names&.any? ? "TOPICS: #{channel_names.join(', ')}" : ""

    <<~PROMPT
      You are an editorial intelligence analyst for Garry's List, a civic
      engagement platform. Your job is to find SUPPLEMENTARY sources that
      would strengthen an existing post.

      ## Current Post

      TITLE: #{@post.title}
      #{@post.tldr.present? ? "TLDR: #{@post.tldr}" : ""}
      #{topics_text}

      #{body_text}

      #{existing_urls_text}

      ## Candidate Supplementary Sources

      #{format_articles(articles)}

      ## Instructions

      Cluster these candidate sources into story angles that could SUPPLEMENT
      the existing post above. Focus on sources that add:
      - New evidence or data points
      - Contrasting perspectives or counterarguments
      - Historical context or precedent
      - Expert analysis or quotes
      - Related developments the post doesn't cover

      Do NOT include sources that merely duplicate what the post already covers.

      For each cluster:
      1. Score worthiness 0-100 based on how much this adds to the existing post
      2. Write "why_interesting" — 1-2 sentences explaining what this adds
      3. Write "editorial_brief" — how the admin should use these sources in revision
      4. Extract evidence_preview with key quotes for quick scanning
      5. Include article_ids for articles in this cluster

      Score ruthlessly — only truly valuable supplementary sources deserve 80+.
      A score below 40 means "not worth adding" and will be auto-dismissed.

      Use the produce_briefing tool to return your clusters.
    PROMPT
  end

  # Strip embed syntax and return plain body text, truncated to 2000 chars.
  def body_excerpt
    text = @post.body.to_s
    return "" if text.blank?
    text = text.gsub(/\{\{(?:tweet|card):[^}]*\}\}/, "").strip
    text.truncate(2000)
  end

  # Standalone search (no post context). Reuses fetch + cluster pipeline
  # but with a simplified prompt that doesn't reference a post.
  def standalone_search!(query:)
    log "[PostSourceFinderService].standalone_search! - query=#{query.truncate(80)}"

    articles = @exa.search(
      query: query,
      num_results: 10,
      contents: { summary: { query: query } }
    )

    log "[PostSourceFinderService].standalone_search! - Exa returned #{articles.length} articles"

    # Tag Exa articles with source
    articles.each { |a| a[:source] = "exa" }

    captain_count = 0
    if CaptainService.available?
      begin
        optimized_query = CaptainQueryOptimizer.optimize(query)
        captain = CaptainService.search_all(optimized_query, limit_per_dataset: 2,
          caller_name: "post_source_finder", caller_context: "standalone")
        captain[:results].each do |r|
          articles << { title: r[:title], url: r[:url], published_date: r[:date],
                        summary: r[:snippet], author: nil, image: nil, source: "captain" }
        end
        captain_count = captain[:results].length
        log "[PostSourceFinderService].standalone_search! - Captain added #{captain_count} articles"
      rescue CaptainService::Error => e
        log "[PostSourceFinderService].standalone_search! - Captain supplement failed: #{e.message}"
      end
    end

    if articles.length < MIN_ARTICLES_FOR_CLUSTERING
      log "[PostSourceFinderService].standalone_search! - too few articles (#{articles.length} < #{MIN_ARTICLES_FOR_CLUSTERING})"
      return { clusters: [], query: query, article_count: articles.length, source_counts: { exa: articles.count { |a| a[:source] == "exa" }, captain: captain_count } }
    end

    prompt = build_standalone_prompt(query, articles)
    clusters_data = call_clustering_llm(prompt: prompt, max_tokens: 4096)

    clusters = clusters_data ? normalize_clusters(clusters_data, articles) : []

    exa_count = articles.count { |a| a[:source] == "exa" }
    { clusters: clusters, query: query, article_count: articles.length, source_counts: { exa: exa_count, captain: captain_count } }
  end

  def build_standalone_prompt(query, articles)
    <<~PROMPT
      You are an editorial intelligence analyst for Garry's List, a civic
      engagement platform. A member has submitted an article idea. Your job
      is to find and cluster relevant sources that could support writing
      an article on this topic.

      ## Article Idea

      #{query}

      ## Candidate Sources

      #{format_articles(articles)}

      ## Instructions

      Cluster these candidate sources into story angles relevant to the
      article idea above. Focus on sources that provide:
      - Evidence, data points, or statistics
      - Expert analysis or official statements
      - Historical context or precedent
      - Contrasting perspectives or counterarguments
      - Recent developments or breaking news

      For each cluster:
      1. Score worthiness 0-100 based on relevance and value for writing this article
      2. Write "why_interesting" — 1-2 sentences explaining what this adds
      3. Write "editorial_brief" — how to use these sources when writing the article
      4. Extract evidence_preview with key quotes for quick scanning
      5. Include article_ids for articles in this cluster

      Score ruthlessly — only truly valuable sources deserve 80+.
      A score below 40 means "not worth using" and will be auto-dismissed.

      Use the produce_briefing tool to return your clusters.
    PROMPT
  end

  # Format article hashes for the LLM prompt.
  # Articles have: title, url, published_date, author, summary, text, source
  def format_articles(articles)
    articles.map.with_index(1) do |article, i|
      source_label = article[:source] == "captain" ? " (newspaper archive)" : ""
      lines = ["[Article #{i} — ID: #{i}#{source_label}]"]
      lines << "Title: #{article[:title]}" if article[:title].present?
      lines << "URL: #{article[:url]}"
      lines << "Published: #{article[:published_date].respond_to?(:strftime) ? article[:published_date].strftime('%Y-%m-%d') : article[:published_date]}" if article[:published_date]
      lines << "Author: #{article[:author]}" if article[:author].present?
      lines << "Summary: #{article[:summary]}" if article[:summary].present?
      lines << "Text:\n#{article[:text].to_s.truncate(3000)}" if article[:text].present?
      lines.join("\n")
    end.join("\n\n---\n\n")
  end
end
