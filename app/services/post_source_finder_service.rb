# Searches for supplementary sources for an existing post using Exa,
# then clusters results via Sonnet LLM into scored story pitches.
# Returns ephemeral data (no DB persistence) for display in the admin UI.
#
# Data flow:
#   PostSourceSearchJob → [this service]
#     → ExaService.search(query from admin textarea)
#     → dedup against existing bundle sources (domain+path match)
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

  def initialize(post, verbose: false)
    @post = post
    @exa = ExaService.new(verbose: verbose)
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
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
      num_results: 15,
      category: "news",
      start_date: 7.days.ago
    )

    log "[PostSourceFinderService].search! - Exa returned #{articles.length} articles"

    # Remove articles that already exist in the post's bundle
    articles = dedup_existing_sources(articles)
    log "[PostSourceFinderService].search! - #{articles.length} articles after dedup"

    if articles.length < MIN_ARTICLES_FOR_CLUSTERING
      log "[PostSourceFinderService].search! - too few articles for clustering (#{articles.length} < #{MIN_ARTICLES_FOR_CLUSTERING})"
      return { clusters: [], query: query, article_count: articles.length }
    end

    prompt = build_prompt(articles)
    clusters_data = call_clustering_llm(prompt: prompt)

    clusters = if clusters_data
      normalize_clusters(clusters_data, articles)
    else
      []
    end

    { clusters: clusters, query: query, article_count: articles.length }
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

  def dedup_existing_sources(articles)
    existing = existing_source_urls
    return articles if existing.empty?

    articles.reject do |article|
      normalized = self.class.normalize_url(article[:url])
      normalized && existing.include?(normalized)
    end
  end

  def existing_source_urls
    return @existing_source_urls if defined?(@existing_source_urls)

    urls = @post.content_bundle&.content_sources&.pluck(:source_url) || []
    @existing_source_urls = urls.filter_map { |url| self.class.normalize_url(url) }.to_set
  end

  def normalize_clusters(clusters_data, articles)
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

      {
        title: ev[:title].to_s.strip,
        url: ev[:url].to_s.strip,
        date: ev[:date].to_s.strip.presence,
        key_quote: ev[:key_quote].to_s.strip.presence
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

  # Format Exa result hashes for the LLM prompt.
  # Exa results have: title, url, published_date, author, summary, text
  def format_articles(articles)
    articles.map.with_index(1) do |article, i|
      lines = ["[Article #{i} — ID: #{i}]"]
      lines << "Title: #{article[:title]}" if article[:title].present?
      lines << "URL: #{article[:url]}"
      lines << "Published: #{article[:published_date]&.strftime('%Y-%m-%d')}" if article[:published_date]
      lines << "Author: #{article[:author]}" if article[:author].present?
      lines << "Summary: #{article[:summary]}" if article[:summary].present?
      lines << "Text:\n#{article[:text].to_s.truncate(3000)}" if article[:text].present?
      lines.join("\n")
    end.join("\n\n---\n\n")
  end
end
