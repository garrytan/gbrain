# frozen_string_literal: true

# Smart article discovery pipeline for finding writing samples by a specific writer.
#
# Six-phase pipeline:
#   1. Parallel search via Exa + Perplexity sonar-pro
#   2. URL heuristic pre-filter (remove homepages, listings, profiles)
#   3. Enrich via FirecrawlService (titles, authors, snippets)
#   4. Groq Maverick classify + venue identify
#   5. Venue crawl — discover more articles at the writer's publishing platforms
#   6. Merge, dedup, cap at MAX_TOTAL_RESULTS
#
# Progressive status via on_status callback:
#   service.search_all(on_status: ->(s) { voice.update!(discovery_status: s) })
#
#   ┌──────────────── SMART DISCOVERY PIPELINE ────────────────────────┐
#   │  Phase 1: Parallel search (~5s wall)                            │
#   │  ┌───────────────┐  ┌─────────────────────────────────┐         │
#   │  │ Exa           │  │ Perplexity sonar-pro            │         │
#   │  │ category:     │  │ search_context_size: "high"     │         │
#   │  │ "article"     │  │ → citations + answer text       │         │
#   │  └───────┬───────┘  └──────────┬──────────────────────┘         │
#   │          │                     │ parse answer for descriptions   │
#   │          └─── Dedup ───────────┘                                │
#   │                  │                                               │
#   │  Phase 2: URL heuristic pre-filter ($0, instant)                │
#   │  Remove: homepages, /tag/, /category/, /author/, /page/N        │
#   │                  │                                               │
#   │  Phase 3: Enrich via Firecrawl (parallel, ~5s wall)             │
#   │  Per-URL: scrape → title, author, snippet                       │
#   │                  │                                               │
#   │  Phase 4: Groq Maverick classify + venue identify (~1.2s)       │
#   │  Single call: filter articles + identify publishing venues      │
#   │  Fallback: return unfiltered on failure                         │
#   │                  │                                               │
#   │  Phase 5: Venue crawl (parallel per venue, ~10s wall)           │
#   │  Per venue (max 3): discover_urls → classify → scrape top 5     │
#   │                  │                                               │
#   │  Phase 6: Merge + finalize (dedup, cap at 30)                   │
#   └──────────────────────────────────────────────────────────────────┘
#
# Usage:
#   service = WriterArticleDiscoveryService.new(voice)
#   service.search_all                      # Full pipeline
#   service.search_all(on_status: callback) # With progressive status
#   service.search_exa                      # Exa only
#   service.search_perplexity_enriched      # Perplexity + enrichment only
#
class WriterArticleDiscoveryService
  PROVIDER_TIMEOUT = 10         # per-provider search timeout (seconds)
  ENRICHMENT_WALL_TIMEOUT = 5   # wall timeout for Firecrawl enrichment (seconds)
  VENUE_CRAWL_TIMEOUT = 15      # wall timeout for all venue crawls (seconds)
  MAX_TOTAL_RESULTS = 30        # cap total discovery results
  MAX_VENUES = 3                # max venues to crawl
  MAX_ARTICLES_PER_VENUE = 5    # max articles to scrape per venue

  # URL patterns that are obviously NOT individual articles
  NON_ARTICLE_URL_PATTERNS = [
    %r{/tag/}i, %r{/tags/}i, %r{/category/}i, %r{/categories/}i,
    %r{/author/}i, %r{/authors/}i, %r{/page/\d+}i,
    %r{/search\?}i, %r{/search/}i,
    %r{\A[^/]*://[^/]+/?\z}, # bare homepages (e.g. https://example.com or https://example.com/)
    %r{/about/?$}i, %r{/contact/?$}i, %r{/archive/?$}i, %r{/archives/?$}i
  ].freeze

  def initialize(voice)
    @voice = voice
    @name = voice.writer_name
    @aliases = voice.writer_aliases || []
  end

  # Full smart discovery pipeline with optional progressive status callback.
  #
  # @param max_results [Integer] max results per search provider
  # @param on_status [Proc, nil] callback receiving status strings
  # @return [Array<Hash>] discovery results
  def search_all(max_results: 25, on_status: nil)
    return [] if @name.blank?

    # Phase 1: Parallel search
    exa_future = Concurrent::Promises.future { search_exa(max_results: max_results) }
    pplx_future = Concurrent::Promises.future { search_perplexity }

    exa_results = exa_future.value(PROVIDER_TIMEOUT) || []
    pplx_results = pplx_future.value(PROVIDER_TIMEOUT) || []

    # Dedup Perplexity against Exa (Exa has richer data — keep those)
    exa_urls = Set.new(exa_results.filter_map { |r| normalize_url(r[:url]) })
    pplx_results.reject! { |r| exa_urls.include?(normalize_url(r[:url])) }

    all_results = exa_results + pplx_results

    # Phase 2: URL heuristic pre-filter
    all_results = filter_obvious_non_articles(all_results)

    # Phase 3: Enrich via Firecrawl
    report_status(on_status, "enriching")
    all_results = enrich_urls(all_results)

    # Phase 4: Groq Maverick classify + venue identify
    report_status(on_status, "classifying")
    classified_results = classify_and_filter_articles(all_results)
    venues = identify_writer_venues(classified_results)

    # Phase 5: Venue crawl
    venue_results = []
    if venues.any?
      report_status(on_status, "crawling_venues")
      venue_results = crawl_venues(venues, existing_urls: Set.new(classified_results.filter_map { |r| normalize_url(r[:url]) }))
    end

    # Phase 6: Merge + finalize
    final = (classified_results + venue_results).first(MAX_TOTAL_RESULTS)
    Rails.logger.info "[WriterArticleDiscoveryService] Final: #{classified_results.size} search + #{venue_results.size} venue = #{final.size} total"
    final
  end

  def search_exa(max_results: 15)
    return [] if @name.blank?

    alias_text = @aliases.any? ? " (#{@aliases.join(', ')})" : ""
    results = ExaService.new.search(
      query: "articles essays written by #{@name}#{alias_text}",
      num_results: max_results,
      category: "article"
    )
    results.map { |r| format_exa_result(r) }
  rescue ExaService::Error => e
    Rails.logger.warn "[WriterArticleDiscoveryService] Exa error: #{e.message}"
    []
  end

  def search_perplexity
    return [] unless PerplexityService.available?
    return [] if @name.blank?

    alias_text = @aliases.any? ? " Also known as: #{@aliases.join(', ')}." : ""
    query = "Find 20 individual articles, essays, or blog posts written by #{@name}.#{alias_text} " \
            "Include pieces from any publication or platform where they publish. " \
            "Return only pieces authored BY this person, not articles about them."

    result = PerplexityService.search_for_writer_articles(query)
    answer_snippets = parse_perplexity_answer(result[:answer], result[:citations])

    Array(result[:citations]).map do |url|
      snippet = answer_snippets[url]
      { title: url, url: url, domain: domain_for(url), author: nil, snippet: snippet,
        published_date: nil, source: "perplexity",
        attribution: { confident: false, match: false, reason: "No byline" } }
    end
  rescue PerplexityService::Error => e
    Rails.logger.warn "[WriterArticleDiscoveryService] Perplexity error: #{e.message}"
    []
  end

  # Public wrapper: search Perplexity + enrich via Firecrawl.
  def search_perplexity_enriched
    enrich_urls(search_perplexity)
  end

  private

  # Parse sonar-pro's narrative answer to extract per-article descriptions.
  # Best-effort: silently returns empty hash on any parse issue.
  #
  # @param answer [String] the narrative answer text
  # @param citations [Array<String>] citation URLs
  # @return [Hash<String, String>] url → description snippet
  def parse_perplexity_answer(answer, citations)
    return {} if answer.blank? || citations.blank?

    snippets = {}
    citations.each_with_index do |url, i|
      # Look for text near citation references like [1], [2], etc.
      citation_ref = "[#{i + 1}]"
      if (idx = answer.index(citation_ref))
        # Grab the sentence containing or preceding the citation
        start = [idx - 200, 0].max
        context = answer[start..idx + citation_ref.length]
        # Extract the last complete sentence before the citation
        sentences = context.split(/[.!?]\s+/)
        snippet = sentences.last&.strip&.gsub(/\[\d+\]/, "")&.strip
        snippets[url] = snippet.truncate(150) if snippet.present? && snippet.length > 10
      end
    end
    snippets
  rescue => e
    Rails.logger.debug "[WriterArticleDiscoveryService] Answer parsing failed: #{e.message}"
    {}
  end

  # Phase 2: Remove URLs that are obviously not individual articles.
  def filter_obvious_non_articles(results)
    before = results.size
    filtered = results.reject do |r|
      url = r[:url].to_s
      NON_ARTICLE_URL_PATTERNS.any? { |pattern| url.match?(pattern) }
    end
    removed = before - filtered.size
    Rails.logger.info "[WriterArticleDiscoveryService] URL pre-filter: removed #{removed}/#{before} obvious non-articles" if removed > 0
    filtered
  end

  # Phase 3: Enrich URL-only results via parallel FirecrawlService.scrape.
  # Falls back to UrlMetadataService per-URL on failure.
  def enrich_urls(results)
    return results if results.empty?

    futures = results.map do |r|
      Concurrent::Promises.future { enrich_single_url(r) }
    end

    enriched = 0
    fallen_back = 0
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + ENRICHMENT_WALL_TIMEOUT

    enriched_results = futures.zip(results).map do |future, original|
      remaining = [deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC), 0].max
      result = future.value(remaining)
      if result && result[:author].present?
        enriched += 1
        result
      else
        fallen_back += 1
        result || fallback_enrich(original)
      end
    end

    Rails.logger.info "[WriterArticleDiscoveryService] Enriched #{enriched}/#{results.size} via Firecrawl, #{fallen_back} via fallback"
    enriched_results
  end

  # Phase 4a: Classify URLs via Groq Maverick
  def classify_and_filter_articles(results)
    return results if results.size <= 1

    classifier = ArticleUrlClassifierService.new
    classifier.filter_articles(results) || results
  end

  # Phase 4b: Identify writer's publishing venues
  def identify_writer_venues(results)
    return [] if results.nil? || results.empty? || @name.blank?

    classifier = ArticleUrlClassifierService.new
    classifier.identify_venues(results, writer_name: @name) || []
  end

  # Phase 5: Crawl venues to discover more articles by this writer.
  #
  # For each venue (max MAX_VENUES):
  #   1. FirecrawlService.discover_urls to get all URLs on the site
  #   2. Filter to only new URLs not already discovered
  #   3. Groq classify to find articles
  #   4. Scrape top MAX_ARTICLES_PER_VENUE articles
  #
  # @param venues [Array<String>] venue root URLs
  # @param existing_urls [Set<String>] URLs already in search results (normalized)
  # @return [Array<Hash>] venue-discovered article results
  def crawl_venues(venues, existing_urls: Set.new)
    return [] if venues.empty?

    venues_to_crawl = venues.first(MAX_VENUES)
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + VENUE_CRAWL_TIMEOUT

    # Parallel discover URLs for each venue
    discover_futures = venues_to_crawl.map do |venue_url|
      Concurrent::Promises.future { discover_venue_urls(venue_url) }
    end

    all_venue_results = []
    discover_futures.zip(venues_to_crawl).each do |future, venue_url|
      remaining = [deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC), 0].max
      break if remaining <= 0

      urls = future.value(remaining) || []
      next if urls.empty?

      # Filter to new URLs only
      new_urls = urls.reject { |u| existing_urls.include?(normalize_url(u)) }
      next if new_urls.empty?

      # Classify and scrape top articles
      venue_articles = scrape_venue_articles(new_urls, venue_url)
      venue_articles.each { |r| existing_urls.add(normalize_url(r[:url])) }
      all_venue_results.concat(venue_articles)
    end

    Rails.logger.info "[WriterArticleDiscoveryService] Venue crawl: #{all_venue_results.size} articles from #{venues_to_crawl.size} venues"
    all_venue_results
  end

  def discover_venue_urls(venue_url)
    FirecrawlService.discover_urls(venue_url, limit: 100)
  rescue => e
    Rails.logger.warn "[WriterArticleDiscoveryService] discover_urls failed for #{venue_url}: #{e.class}: #{e.message}"
    []
  end

  # Classify venue URLs and scrape the top articles.
  def scrape_venue_articles(urls, venue_url)
    venue_domain = domain_for(venue_url)

    # Build lightweight result hashes for classification
    candidate_results = urls.map { |u| { url: u, title: u, domain: venue_domain } }

    # Pre-filter obvious non-articles
    candidate_results = filter_obvious_non_articles(candidate_results)
    return [] if candidate_results.empty?

    # Classify via Groq
    classifier = ArticleUrlClassifierService.new
    articles = classifier.filter_articles(candidate_results) || candidate_results

    # Rank: prefer URLs with dates and long path segments (more likely to be articles)
    ranked = rank_article_urls(articles)
    top = ranked.first(MAX_ARTICLES_PER_VENUE)

    # Scrape each
    top.filter_map do |r|
      enrich_single_url(r.merge(source: "venue:#{venue_domain}"))
    rescue => e
      Rails.logger.debug "[WriterArticleDiscoveryService] Venue scrape failed for #{r[:url]}: #{e.class}"
      nil
    end
  end

  # Rank candidate article URLs. Prefer URLs with dates and longer slugs.
  def rank_article_urls(results)
    results.sort_by do |r|
      url = r[:url].to_s
      score = 0
      score += 2 if url.match?(%r{/\d{4}/\d{2}/}) # URL contains date pattern
      score += 1 if url.split("/").last.to_s.length > 20 # Long slug
      score += 1 if url.match?(%r{\.(html?|htm)$}i) # Explicit article extension
      -score # Sort descending (highest score first)
    end
  end

  def enrich_single_url(result)
    scraped = FirecrawlService.scrape(result[:url])
    result.merge(
      title: scraped[:title].presence || result[:title],
      author: scraped[:author],
      domain: domain_for(result[:url]),
      snippet: clean_markdown_for_snippet(scraped[:content]),
      published_date: scraped[:published_at]&.to_s,
      attribution: classify_attribution(scraped[:author])
    )
  rescue => e
    Rails.logger.debug "[WriterArticleDiscoveryService] Firecrawl failed for #{result[:url]}: #{e.class}: #{e.message}"
    fallback_enrich(result)
  end

  def fallback_enrich(result)
    meta = UrlMetadataService.fetch([result[:url]])[result[:url]] || {}
    result.merge(
      title: meta[:title].presence || result[:title],
      domain: meta[:domain].presence || domain_for(result[:url])
    )
  end

  def format_exa_result(r)
    raw_snippet = r[:summary].presence || r[:text]
    { title: r[:title],
      url: r[:url],
      domain: domain_for(r[:url]),
      author: r[:author],
      snippet: clean_markdown_for_snippet(raw_snippet),
      published_date: r[:published_date]&.to_s,
      source: "exa",
      attribution: classify_attribution(r[:author]) }
  end

  # Clean content for snippet display using the battle-tested ArticleContentCleanerService
  # (strips nav, ads, footers, images, link URLs) then take leading prose.
  # Also strips any leftover HTML tags that survive Firecrawl's markdown conversion.
  def clean_markdown_for_snippet(content)
    return nil if content.blank?

    cleaned = ArticleContentCleanerService.clean(content)
    return nil if cleaned.blank?

    # Strip any leftover HTML tags (Firecrawl sometimes leaves <br>, <br/>, etc.)
    cleaned.gsub!(/<[^>]+>/, " ")
    cleaned.gsub!(/\s{2,}/, " ")

    # Take first substantive lines of prose (skip tiny fragments)
    lines = cleaned.split("\n").map(&:strip).reject { |l| l.length < 20 }
    lines.first(3).join(" ").truncate(250).presence
  end

  def classify_attribution(author_byline)
    all_names = [@name, *@aliases].compact.map(&:downcase)
    if author_byline.present? && all_names.any? { |n| author_byline.downcase.include?(n) }
      { confident: true, match: true, reason: "Byline match" }
    elsif author_byline.present?
      { confident: true, match: false, reason: "Different author: #{author_byline}" }
    else
      { confident: false, match: false, reason: "No byline" }
    end
  end

  def report_status(callback, status)
    return unless callback

    callback.call(status)
  rescue => e
    Rails.logger.warn "[WriterArticleDiscoveryService] Status callback failed (#{status}): #{e.message}"
  end

  def normalize_url(url)
    PostSourceFinderService.normalize_url(url)
  end

  def domain_for(url)
    URI.parse(url.to_s).host&.sub(/\Awww\./, "") || url
  rescue URI::InvalidURIError
    url
  end
end
