require "test_helper"

# Smoke tests for Captain Datasets API (paywalled article access)
#
# Tests real API calls to https://api.runcaptain.com — fetch articles and search
# across Washington Post, NY Times, and SF Standard datasets.
#
# Usage:
#   API_SMOKE=1 bin/test-lane test/smoke/captain_test.rb
#   API_SMOKE=1 bin/test-lane test/smoke/captain_test.rb -n test_fetch_washpost_article
#
class CaptainSmokeTest < ActiveSupport::TestCase
  setup do
    unless ENV["API_SMOKE"]
      skip "Skipping smoke test (set API_SMOKE=1 to run)"
    end

    # Unstub Captain for real API calls
    CaptainService.unstub(:fetch_article)
    CaptainService.unstub(:search)
    CaptainService.unstub(:search_all)
    CaptainService.unstub(:available?)
  end

  # ============================================
  # Availability
  # ============================================

  test "captain service is available" do
    skip_unless_captain_configured

    assert CaptainService.available?, "Expected CaptainService.available? to be true"
    puts "  [PASS] CaptainService.available? = true"
  end

  # ============================================
  # Fetch Article by URL
  # ============================================

  test "fetch washpost article" do
    skip_unless_captain_configured

    result, url = fetch_first_working_article("washpost", "politics")
    skip "No fetchable WaPo articles found" unless result

    assert result[:title].present?, "Expected title"
    assert result[:content].present?, "Expected content"
    assert result[:dataset] == "washpost", "Expected washpost dataset, got: #{result[:dataset]}"

    puts "  [PASS] WaPo fetch: \"#{result[:title].truncate(60)}\" (#{result[:chars]} chars)"
    puts "    URL: #{url}"
  end

  test "fetch nytimes article" do
    skip_unless_captain_configured

    result, url = fetch_first_working_article("nytimes", "California")
    skip "No fetchable NYT articles found (Captain fetch_article may be down for nytimes)" unless result

    assert result[:title].present?, "Expected title"
    assert result[:content].present?, "Expected content"
    assert result[:dataset] == "nytimes", "Expected nytimes dataset, got: #{result[:dataset]}"

    puts "  [PASS] NYT fetch: \"#{result[:title].truncate(60)}\" (#{result[:chars]} chars)"
    puts "    URL: #{url}"
  end

  test "fetch sfstandard article" do
    skip_unless_captain_configured

    result, url = fetch_first_working_article("sfstandard", "San Francisco")
    skip "No fetchable SF Standard articles found" unless result

    assert result[:title].present?, "Expected title"
    assert result[:content].present?, "Expected content"
    assert result[:dataset] == "sfstandard", "Expected sfstandard dataset, got: #{result[:dataset]}"

    puts "  [PASS] SF Standard fetch: \"#{result[:title].truncate(60)}\" (#{result[:chars]} chars)"
    puts "    URL: #{url}"
  end

  # ============================================
  # Search
  # ============================================

  test "search washpost" do
    skip_unless_captain_configured

    result = CaptainService.search("washpost", "housing policy", limit: 3, caller_name: "smoke_test")

    assert result[:results].is_a?(Array), "Expected results array"
    assert result[:results].length > 0, "Expected at least one result"
    assert result[:results].first[:title].present?, "Expected result title"
    assert result[:results].first[:url].present?, "Expected result URL"

    puts "  [PASS] WaPo search 'housing policy': #{result[:results].length} results"
    result[:results].each_with_index do |r, i|
      puts "    #{i + 1}. #{r[:title].truncate(70)} (#{r[:date]})"
    end
  end

  test "search nytimes" do
    skip_unless_captain_configured

    result = CaptainService.search("nytimes", "California wildfires", limit: 3, caller_name: "smoke_test")

    assert result[:results].is_a?(Array), "Expected results array"
    assert result[:results].length > 0, "Expected at least one result"

    puts "  [PASS] NYT search 'California wildfires': #{result[:results].length} results"
    result[:results].each_with_index do |r, i|
      puts "    #{i + 1}. #{r[:title].truncate(70)} (#{r[:date]})"
    end
  end

  test "search sfstandard" do
    skip_unless_captain_configured

    result = CaptainService.search("sfstandard", "San Francisco", limit: 3, caller_name: "smoke_test")

    assert result[:results].is_a?(Array), "Expected results array"
    assert result[:results].length > 0, "Expected at least one result"

    puts "  [PASS] SF Standard search 'San Francisco': #{result[:results].length} results"
    result[:results].each_with_index do |r, i|
      puts "    #{i + 1}. #{r[:title].truncate(70)} (#{r[:date]})"
    end
  end

  # ============================================
  # Search with Author Filter
  # ============================================

  test "search with author filter returns author field" do
    skip_unless_captain_configured

    result = CaptainService.search("sfchronicle", "Jill Tucker", limit: 5,
      author: "Jill Tucker", caller_name: "smoke_test")

    assert result[:results].is_a?(Array), "Expected results array"
    assert result[:results].length > 0, "Expected results for known SF Chronicle writer"

    puts "  [PASS] Author-filtered search 'Jill Tucker': #{result[:results].length} results"
    result[:results].each_with_index do |r, i|
      assert r[:author].present?, "Expected author field in search result: #{r[:title]}"
      puts "    #{i + 1}. #{r[:title]&.truncate(60)} (author: #{r[:author]})"
    end
  end

  test "search_all with author filter" do
    skip_unless_captain_configured

    result = CaptainService.search_all("Jill Tucker", limit_per_dataset: 3,
      author: "Jill Tucker", caller_name: "smoke_test")

    assert result[:results].is_a?(Array), "Expected results array"

    puts "  [PASS] Batch author-filtered search: #{result[:results].length} results"
    result[:results].first(5).each_with_index do |r, i|
      puts "    #{i + 1}. [#{r[:source]}] #{r[:title]&.truncate(50)} (author: #{r[:author]})"
    end
  end

  # ============================================
  # Search All (cross-publisher)
  # ============================================

  test "search all publishers" do
    skip_unless_captain_configured

    start_time = Time.current
    result = CaptainService.search_all("immigration policy", limit_per_dataset: 3, caller_name: "smoke_test")
    elapsed = Time.current - start_time

    assert result[:results].is_a?(Array), "Expected results array"
    assert result[:results].length > 0, "Expected at least one result across all publishers"

    # Check we got results from multiple sources
    sources = result[:results].map { |r| r[:source] }.compact.uniq
    puts "  [PASS] search_all 'immigration policy': #{result[:results].length} results from #{sources.length} sources in #{elapsed.round(2)}s"
    puts "    Sources: #{sources.join(', ')}"
    if result[:errors].any?
      puts "    Errors: #{result[:errors].join('; ')}"
    end

    result[:results].first(5).each_with_index do |r, i|
      puts "    #{i + 1}. [#{r[:source]}] #{r[:title]&.truncate(60)} (#{r[:date]})"
    end
  end

  # ============================================
  # Concurrency
  # ============================================

  test "concurrent searches work" do
    skip_unless_captain_configured

    queries = {
      "washpost" => "economy",
      "nytimes" => "technology",
      "sfstandard" => "housing"
    }

    start_time = Time.current
    threads = queries.map do |dataset, query|
      Thread.new do
        result = CaptainService.search(dataset, query, limit: 3, caller_name: "smoke_test")
        { dataset: dataset, query: query, count: result[:results].length }
      end
    end

    results = threads.map(&:value)
    elapsed = Time.current - start_time

    assert_equal 3, results.length, "Expected 3 results"
    results.each do |r|
      assert r[:count] > 0, "Expected results for #{r[:dataset]}/#{r[:query]}"
    end

    puts "  [PASS] Concurrent search (3 datasets): #{elapsed.round(2)}s total"
    results.each do |r|
      puts "    [#{r[:dataset]}] '#{r[:query]}': #{r[:count]} results"
    end
  end

  # ============================================
  # Error handling
  # ============================================

  test "unsupported url raises client error" do
    skip_unless_captain_configured

    error = assert_raises(CaptainService::ClientError) do
      CaptainService.fetch_article("https://www.cnn.com/some-article", caller_name: "smoke_test")
    end

    assert_includes error.message, "Unsupported URL"
    puts "  [PASS] Unsupported URL correctly raises ClientError: #{error.message.truncate(60)}"
  end

  # ============================================
  # Response time benchmarks
  # ============================================

  test "response times are reasonable" do
    skip_unless_captain_configured

    timings = {}

    # Single search (most reliable operation)
    start = Time.current
    CaptainService.search("washpost", "economy", limit: 5, caller_name: "smoke_test")
    timings[:search] = Time.current - start

    # search_all (3 sequential HTTP calls)
    start = Time.current
    CaptainService.search_all("climate change", limit_per_dataset: 3, caller_name: "smoke_test")
    timings[:search_all] = Time.current - start

    # Single fetch — use a search-discovered URL for reliability
    search_result = CaptainService.search("washpost", "politics", limit: 1, caller_name: "smoke_test")
    url = search_result[:results].first&.dig(:url)
    if url
      start = Time.current
      CaptainService.fetch_article(url, caller_name: "smoke_test")
      timings[:fetch] = Time.current - start
    end

    puts "  [PASS] Response times:"
    timings.each do |name, t|
      label = case name
              when :search_all then "search_all:     #{t.round(3)}s (3 datasets sequential)"
              else "#{name}:#{' ' * (15 - name.to_s.length)}#{t.round(3)}s"
      end
      puts "    #{label}"
    end

    # Sanity check — if any single call takes >30s, something is wrong
    timings.each do |name, t|
      assert t < 30, "#{name} took #{t.round(1)}s — expected <30s"
    end
  end

  # ============================================
  # Pipeline Integration (S1)
  # ============================================

  test "S1: UrlContentFetcher fetches Captain-supported URL via Captain" do
    skip_unless_captain_configured

    # Unstub Firecrawl too — we want to verify Captain is used, not Firecrawl
    FirecrawlService.unstub(:scrape) rescue nil

    # Search for a real article URL to test with
    result, url = fetch_first_working_article("washpost", "politics")
    skip "No fetchable WaPo articles found for pipeline test" unless result

    # Now test through UrlContentFetcher (the pipeline entry point)
    source = ContentSource.create!(
      source_url: url,
      source_type: :article,
      crawl_status: :crawl_pending
    )

    fetched = UrlContentFetcher.fetch(url, source: source, verbose: true)

    assert_kind_of ContentSource, fetched
    assert_equal "crawl_complete", fetched.crawl_status
    assert fetched.raw_content.present?, "Expected raw_content from Captain pipeline fetch"
    assert fetched.title.present?, "Expected title from Captain pipeline fetch"
    assert_equal "captain", fetched.metadata["fetched_via"], "Expected fetched_via=captain"
    assert_equal "washpost", fetched.metadata["captain_dataset"]
    assert fetched.word_count.present?, "Expected word_count to be calculated"

    puts "  [PASS] UrlContentFetcher pipeline: \"#{fetched.title.truncate(60)}\" (#{fetched.raw_content.length} chars)"
    puts "    URL: #{url}"
    puts "    Metadata: fetched_via=#{fetched.metadata['fetched_via']}, dataset=#{fetched.metadata['captain_dataset']}"

    # Cleanup
    source.destroy!
  end

  private

  def skip_unless_captain_configured
    has_key = Rails.application.credentials.dig(:captain, :api_key).present? || ENV["CAPTAIN_API_KEY"].present?
    has_org = Rails.application.credentials.dig(:captain, :org_id).present? || ENV["CAPTAIN_ORG_ID"].present?
    skip "Captain API key not configured" unless has_key
    skip "Captain org ID not configured" unless has_org
  end

  # Search for articles, then try fetching each until one works.
  # Captain search sometimes returns section/index URLs or articles whose
  # content can't be fetched — this helper handles that gracefully.
  def fetch_first_working_article(dataset, query)
    search_result = CaptainService.search(dataset, query, limit: 5, caller_name: "smoke_test")

    # Filter to actual article URLs (skip homepages, section pages)
    article_urls = search_result[:results]
      .select { |r| r[:url].present? && looks_like_article_url?(r[:url]) }
      .map { |r| r[:url] }

    article_urls.each do |url|
      begin
        result = CaptainService.fetch_article(url, caller_name: "smoke_test")
        return [result, url] if result[:title].present? && result[:content].present?
        puts "  [SKIP] Fetched but empty content: #{url}"
      rescue CaptainService::Error => e
        puts "  [SKIP] Fetch failed: #{e.message.truncate(80)}"
      end
    end

    [nil, nil]
  end

  # Heuristic: article URLs typically have date components or multiple path segments
  def looks_like_article_url?(url)
    path = URI.parse(url).path.to_s
    # Must have more than just domain + one segment (e.g., /section/politics is not an article)
    segments = path.split("/").reject(&:blank?)
    segments.length >= 2 && !path.match?(%r{^/section/})
  rescue URI::InvalidURIError
    false
  end
end
