require "test_helper"

class CaptainServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub Captain methods for these tests
    CaptainService.unstub(:available?)
    CaptainService.unstub(:fetch_article)
    CaptainService.unstub(:search)
    CaptainService.unstub(:search_all)
    Rails.cache.clear
  end

  # --- supported_url? ---

  test "supported_url? returns true for washingtonpost.com" do
    assert CaptainService.supported_url?("https://www.washingtonpost.com/politics/2026/article")
  end

  test "supported_url? returns true for nytimes.com" do
    assert CaptainService.supported_url?("https://www.nytimes.com/2026/02/07/us/article.html")
  end

  test "supported_url? returns true for sfstandard.com" do
    assert CaptainService.supported_url?("https://sfstandard.com/2026/02/07/article")
  end

  test "supported_url? returns true for new datasets" do
    assert CaptainService.supported_url?("https://www.newyorker.com/news/article")
    assert CaptainService.supported_url?("https://www.theatlantic.com/politics/article")
    assert CaptainService.supported_url?("https://www.latimes.com/california/story")
    assert CaptainService.supported_url?("https://www.sacbee.com/news/article")
    assert CaptainService.supported_url?("https://www.sfchronicle.com/bayarea/article")
    assert CaptainService.supported_url?("https://www.mercurynews.com/2026/article")
  end

  test "supported_url? returns false for unsupported domain" do
    refute CaptainService.supported_url?("https://www.cnn.com/article")
  end

  test "supported_url? returns false for invalid URL" do
    refute CaptainService.supported_url?("not a url")
  end

  # --- dataset_for_url ---

  test "dataset_for_url maps washingtonpost.com to washpost" do
    assert_equal "washpost", CaptainService.dataset_for_url("https://www.washingtonpost.com/world/article")
  end

  test "dataset_for_url maps nytimes.com to nytimes" do
    assert_equal "nytimes", CaptainService.dataset_for_url("https://www.nytimes.com/article")
  end

  test "dataset_for_url maps sfstandard.com to sfstandard" do
    assert_equal "sfstandard", CaptainService.dataset_for_url("https://sfstandard.com/article")
  end

  test "dataset_for_url maps new domains" do
    assert_equal "newyorker", CaptainService.dataset_for_url("https://www.newyorker.com/article")
    assert_equal "theatlantic", CaptainService.dataset_for_url("https://www.theatlantic.com/article")
    assert_equal "latimes", CaptainService.dataset_for_url("https://www.latimes.com/article")
    assert_equal "sacbee", CaptainService.dataset_for_url("https://www.sacbee.com/article")
    assert_equal "sfchronicle", CaptainService.dataset_for_url("https://www.sfchronicle.com/article")
    assert_equal "sjmercury", CaptainService.dataset_for_url("https://www.mercurynews.com/article")
  end

  test "dataset_for_url returns nil for unsupported domain" do
    assert_nil CaptainService.dataset_for_url("https://www.cnn.com/article")
  end

  # --- dataset groups ---

  test "datasets_for_group returns national datasets" do
    assert_equal %w[washpost nytimes newyorker theatlantic], CaptainService.datasets_for_group(:national)
  end

  test "datasets_for_group returns bay_area datasets" do
    assert_equal %w[sfstandard sfchronicle sjmercury], CaptainService.datasets_for_group(:bay_area)
  end

  test "datasets_for_group returns california datasets" do
    assert_equal %w[latimes sacbee], CaptainService.datasets_for_group(:california)
  end

  test "datasets_for_group raises for unknown group" do
    assert_raises(KeyError) { CaptainService.datasets_for_group(:unknown) }
  end

  # --- fetch_article ---

  test "fetch_article returns parsed article data" do
    stub_response = {
      "dataset" => "washpost",
      "url" => "https://www.washingtonpost.com/article",
      "title" => "Test Article",
      "author" => "Jane Doe",
      "date" => "2026-02-07",
      "chars" => 5000,
      "content" => "# Article\n\nFull article content here."
    }

    stub_faraday_get(200, stub_response)

    result = CaptainService.fetch_article("https://www.washingtonpost.com/article", caller_name: "test")

    assert_equal "Test Article", result[:title]
    assert_equal "Jane Doe", result[:author]
    assert_equal "2026-02-07", result[:date]
    assert_equal 5000, result[:chars]
    assert_includes result[:content], "Full article content"
    assert_equal "washpost", result[:dataset]
  end

  test "fetch_article logs API call" do
    stub_response = {
      "dataset" => "washpost", "url" => "https://www.washingtonpost.com/article",
      "title" => "Test", "content" => "Content"
    }
    stub_faraday_get(200, stub_response)

    assert_difference "CaptainApiLog.count", 1 do
      CaptainService.fetch_article("https://www.washingtonpost.com/article",
        caller_name: "test_caller", caller_context: "post_42")
    end

    log = CaptainApiLog.last
    assert_equal "fetch_article", log.endpoint
    assert_equal "washpost", log.dataset
    assert_equal "test_caller", log.caller_name
    assert_equal "post_42", log.caller_context
    refute log.cache_hit
    refute log.error
  end

  test "fetch_article caches result" do
    stub_response = {
      "dataset" => "washpost", "url" => "https://www.washingtonpost.com/article",
      "title" => "Cached", "content" => "Content"
    }
    stub_faraday_get(200, stub_response)

    # Use a real memory store for this test (test env uses null_store)
    with_memory_cache do
      # First call — API hit
      CaptainService.fetch_article("https://www.washingtonpost.com/article", caller_name: "test")

      # Second call — cache hit
      result = CaptainService.fetch_article("https://www.washingtonpost.com/article", caller_name: "test")
      assert_equal "Cached", result[:title]

      # Both calls logged, second is cache_hit
      logs = CaptainApiLog.where(endpoint: "fetch_article").order(:id)
      assert_equal 2, logs.count
      refute logs.first.cache_hit
      assert logs.last.cache_hit
    end
  end

  test "fetch_article handles URL with query params" do
    stub_response = {
      "dataset" => "washpost",
      "url" => "https://www.washingtonpost.com/article?utm_source=foo&ref=bar",
      "title" => "Article With Params",
      "content" => "Content here"
    }

    stub_faraday_get(200, stub_response)

    result = CaptainService.fetch_article("https://www.washingtonpost.com/article?utm_source=foo&ref=bar", caller_name: "test")

    assert_equal "Article With Params", result[:title]
  end

  test "fetch_article raises ClientError for unsupported URL" do
    assert_raises(CaptainService::ClientError) do
      CaptainService.fetch_article("https://www.cnn.com/article", caller_name: "test")
    end
  end

  test "fetch_article raises ClientError on 401" do
    stub_faraday_get(401, { "error" => "unauthorized" })

    assert_raises(CaptainService::ClientError) do
      CaptainService.fetch_article("https://www.washingtonpost.com/article", caller_name: "test")
    end
  end

  test "fetch_article logs errors" do
    stub_faraday_get(503, { "error" => "unavailable" })

    assert_raises(CaptainService::ServerError) do
      CaptainService.fetch_article("https://www.washingtonpost.com/article", caller_name: "test")
    end

    log = CaptainApiLog.last
    assert log.error
    assert_includes log.error_message, "unavailable"
  end

  test "fetch_article raises ServerError on 503" do
    stub_faraday_get(503, { "error" => "unavailable" })

    assert_raises(CaptainService::ServerError) do
      CaptainService.fetch_article("https://www.washingtonpost.com/article", caller_name: "test")
    end
  end

  test "fetch_article raises Error when response has error field" do
    stub_faraday_get(200, { "error" => "Article not found" })

    assert_raises(CaptainService::Error) do
      CaptainService.fetch_article("https://www.washingtonpost.com/article", caller_name: "test")
    end
  end

  # --- search ---

  test "search returns parsed results" do
    stub_response = {
      "dataset" => "washpost",
      "query" => "housing california",
      "results" => [
        { "title" => "Housing Crisis", "url" => "https://washingtonpost.com/housing", "snippet" => "A look at...", "date" => "2026-02-01", "source" => "washpost", "author" => "Jane Doe" },
        { "title" => "CA Zoning", "url" => "https://washingtonpost.com/zoning", "snippet" => "New laws...", "date" => "2026-01-15", "source" => "washpost", "author" => "John Smith" }
      ],
      "total_results" => 2,
      "limit" => 10
    }

    stub_faraday_get(200, stub_response)

    result = CaptainService.search("washpost", "housing california", limit: 10, caller_name: "test")

    assert_equal 2, result[:results].size
    assert_equal "Housing Crisis", result[:results][0][:title]
    assert_equal "CA Zoning", result[:results][1][:title]
    assert_equal "Jane Doe", result[:results][0][:author]
    assert_equal "John Smith", result[:results][1][:author]
    assert_equal 2, result[:total_results]
  end

  test "search logs API call" do
    stub_response = {
      "dataset" => "washpost", "query" => "housing",
      "results" => [{ "title" => "Article", "url" => "https://example.com" }],
      "total_results" => 1
    }
    stub_faraday_get(200, stub_response)

    assert_difference "CaptainApiLog.count", 1 do
      CaptainService.search("washpost", "housing", limit: 5, caller_name: "fact_check", caller_context: "post_1")
    end

    log = CaptainApiLog.last
    assert_equal "search", log.endpoint
    assert_equal "washpost", log.dataset
    assert_equal "housing", log.query
    assert_equal "fact_check", log.caller_name
    assert_equal 1, log.result_count
    refute log.cache_hit
  end

  test "search caches result" do
    stub_response = {
      "dataset" => "washpost", "query" => "cached query",
      "results" => [{ "title" => "Article", "url" => "https://example.com" }],
      "total_results" => 1
    }
    stub_faraday_get(200, stub_response)

    with_memory_cache do
      # First call — API hit
      CaptainService.search("washpost", "cached query", limit: 5, caller_name: "test")

      # Second call — cache hit
      result = CaptainService.search("washpost", "cached query", limit: 5, caller_name: "test")
      assert_equal 1, result[:results].size

      logs = CaptainApiLog.where(endpoint: "search", query: "cached query").order(:id)
      assert_equal 2, logs.count
      refute logs.first.cache_hit
      assert logs.last.cache_hit
    end
  end

  test "search raises ClientError for unknown dataset" do
    assert_raises(CaptainService::ClientError) do
      CaptainService.search("foxnews", "test query", caller_name: "test")
    end
  end

  test "search logs errors" do
    stub_faraday_get(503, { "error" => "unavailable" })

    assert_raises(CaptainService::ServerError) do
      CaptainService.search("washpost", "failing query", caller_name: "test")
    end

    log = CaptainApiLog.last
    assert log.error
    assert_equal "washpost", log.dataset
  end

  test "search passes author param to API" do
    response = stub(status: 200, body: {
      "dataset" => "washpost", "query" => "housing",
      "results" => [{ "title" => "Article", "url" => "https://example.com", "author" => "Jane Doe" }],
      "total_results" => 1
    }, headers: {})
    connection = stub
    connection.expects(:get).with("v2/datasets/washpost/search", has_entries(q: "housing", author: "Jane Doe")).returns(response)
    CaptainService.stubs(:connection).returns(connection)

    result = CaptainService.search("washpost", "housing", author: "Jane Doe", caller_name: "test")
    assert_equal "Jane Doe", result[:results][0][:author]
  end

  # --- search_all (batch) ---

  test "search_all combines results via batch search" do
    batch_response = {
      "query" => "housing",
      "datasets_searched" => CaptainService::DATASETS.values,
      "results" => CaptainService::DATASETS.values.map { |ds|
        { "title" => "Article from #{ds}", "url" => "https://example.com/#{ds}", "snippet" => "...", "date" => "2026-03-01", "source" => ds }
      },
      "total_results" => 9,
      "results_by_dataset" => {},
      "errors" => {}
    }

    posted_body = nil
    stub_faraday_post(200, batch_response) { |_url, body|
      posted_body = JSON.parse(body) rescue nil
      true
    }

    result = CaptainService.search_all("housing", limit_per_dataset: 3, caller_name: "test")

    assert_equal 9, result[:results].size
    assert_empty result[:errors]
    # Verify limit_per_dataset translation: 3 * 9 datasets = 27
    assert_equal 27, posted_body["limit"]
    assert_equal CaptainService::DATASETS.values, posted_body["datasets"]
  end

  test "search_all accepts datasets param to search subset" do
    batch_response = {
      "query" => "housing",
      "datasets_searched" => %w[washpost nytimes],
      "results" => [
        { "title" => "WaPo", "url" => "https://example.com/wapo", "source" => "washpost" },
        { "title" => "NYT", "url" => "https://example.com/nyt", "source" => "nytimes" }
      ],
      "total_results" => 2,
      "errors" => {}
    }

    stub_faraday_post(200, batch_response)

    result = CaptainService.search_all("housing", limit_per_dataset: 2,
      datasets: %w[washpost nytimes], caller_name: "test")

    assert_equal 2, result[:results].size
  end

  test "search_all returns partial results when some datasets have errors" do
    batch_response = {
      "query" => "test",
      "datasets_searched" => CaptainService::DATASETS.values,
      "results" => [
        { "title" => "WaPo Article", "url" => "https://washingtonpost.com/1", "source" => "washpost" }
      ],
      "total_results" => 1,
      "errors" => { "nytimes" => "Dataset service unavailable" }
    }

    stub_faraday_post(200, batch_response)

    result = CaptainService.search_all("test", limit_per_dataset: 1, caller_name: "test")

    assert_equal 1, result[:results].size
    assert_equal 1, result[:errors].size
    assert_includes result[:errors].first, "nytimes"
  end

  test "search_all raises when all datasets fail" do
    batch_response = {
      "query" => "test",
      "datasets_searched" => CaptainService::DATASETS.values,
      "results" => [],
      "total_results" => 0,
      "errors" => { "washpost" => "unavailable", "nytimes" => "unavailable" }
    }

    stub_faraday_post(200, batch_response)

    error = assert_raises(CaptainService::Error) do
      CaptainService.search_all("test", limit_per_dataset: 1, caller_name: "test")
    end
    assert_includes error.message, "All datasets failed"

    # Verify error is logged with batch_search endpoint
    log = CaptainApiLog.last
    assert_equal "batch_search", log.endpoint
    assert log.error
  end

  test "search_all caps total limit at 100" do
    batch_response = {
      "query" => "test",
      "results" => [],
      "total_results" => 0,
      "errors" => {}
    }

    posted_body = nil
    stub_faraday_post(200, batch_response) { |_url, body|
      posted_body = JSON.parse(body) rescue nil
      true
    }

    # 20 * 9 datasets = 180, capped at 100
    CaptainService.search_all("test", limit_per_dataset: 20, caller_name: "test")

    assert_equal 100, posted_body["limit"]
  end

  test "search_all passes author param in POST body" do
    batch_response = {
      "query" => "housing",
      "results" => [{ "title" => "Article", "url" => "https://example.com/1", "source" => "washpost", "author" => "Jane Doe" }],
      "total_results" => 1,
      "errors" => {}
    }

    posted_body = nil
    stub_faraday_post(200, batch_response) { |_url, body|
      posted_body = JSON.parse(body) rescue nil
      true
    }

    CaptainService.search_all("housing", author: "Jane Doe", caller_name: "test")

    assert_equal "Jane Doe", posted_body["author"]
  end

  # --- cache keys ---

  test "cache keys differ when author is present vs nil" do
    key_without = CaptainService.send(:search_cache_key, "washpost", "housing", 10)
    key_with = CaptainService.send(:search_cache_key, "washpost", "housing", 10, "Jane Doe")
    refute_equal key_without, key_with

    batch_without = CaptainService.send(:batch_search_cache_key, "housing", %w[washpost nytimes], 10)
    batch_with = CaptainService.send(:batch_search_cache_key, "housing", %w[washpost nytimes], 10, "Jane Doe")
    refute_equal batch_without, batch_with
  end

  # --- within_daily_limit? ---

  test "within_daily_limit? delegates to CaptainApiLog" do
    CaptainApiLog.stubs(:within_daily_limit?).returns(true)
    assert CaptainService.within_daily_limit?

    CaptainApiLog.stubs(:within_daily_limit?).returns(false)
    refute CaptainService.within_daily_limit?
  end

  # --- available? ---

  test "available? returns true when credentials present" do
    Rails.application.credentials.stubs(:dig).with(:captain, :api_key).returns("test-key")
    Rails.application.credentials.stubs(:dig).with(:captain, :org_id).returns("test-org")

    assert CaptainService.available?
  end

  test "available? returns false when api_key missing" do
    Rails.application.credentials.stubs(:dig).with(:captain, :api_key).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:captain, :org_id).returns("test-org")
    ENV.stubs(:[]).with("CAPTAIN_API_KEY").returns(nil)
    ENV.stubs(:[]).with("CAPTAIN_ORG_ID").returns(nil)

    refute CaptainService.available?
  end

  # --- retry logic ---

  test "retries on transient error then succeeds" do
    success_response = stub(status: 200, body: {
      "results" => [{ "title" => "Article", "url" => "https://example.com/1" }],
      "total_results" => 1, "query" => "test"
    })

    call_count = 0
    connection = stub
    connection.stubs(:get).with { |*_args|
      call_count += 1
      raise Faraday::ConnectionFailed, "Connection refused" if call_count == 1
      true
    }.returns(success_response)
    CaptainService.stubs(:connection).returns(connection)
    CaptainService.stubs(:sleep) # Don't actually sleep in tests

    result = CaptainService.search("washpost", "test", limit: 1, caller_name: "test")

    assert_equal 1, result[:results].size
    assert_equal 2, call_count
  end

  test "JSON::ParserError is caught and wrapped as ServerError" do
    connection = stub
    connection.stubs(:get).raises(JSON::ParserError, "unexpected token")
    CaptainService.stubs(:connection).returns(connection)

    error = assert_raises(CaptainService::ServerError) do
      CaptainService.search("washpost", "test", caller_name: "test")
    end
    assert_includes error.message, "Malformed JSON"
  end

  # --- DATASET_LABELS ---

  test "DATASET_LABELS has entries for all datasets" do
    CaptainService::DATASETS.each_value do |dataset|
      assert CaptainService::DATASET_LABELS.key?(dataset),
        "Missing DATASET_LABELS entry for #{dataset}"
    end
  end

  private

  def stub_faraday_get(status, body)
    response = stub(status: status, body: body, headers: {})
    connection = stub
    connection.stubs(:get).returns(response)
    CaptainService.stubs(:connection).returns(connection)
  end

  def stub_faraday_post(status, body, &block)
    response = stub(status: status, body: body, headers: {})
    connection = stub
    if block
      connection.stubs(:post).with(&block).returns(response)
    else
      connection.stubs(:post).returns(response)
    end
    CaptainService.stubs(:connection).returns(connection)
  end

  # Temporarily swap in a memory cache store for cache behavior tests
  def with_memory_cache
    original = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    yield
  ensure
    Rails.cache = original
  end
end
