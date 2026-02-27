require "test_helper"

class CaptainServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub Captain methods for these tests
    CaptainService.unstub(:available?)
    CaptainService.unstub(:fetch_article)
    CaptainService.unstub(:search)
    CaptainService.unstub(:search_all)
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

  test "dataset_for_url returns nil for unsupported domain" do
    assert_nil CaptainService.dataset_for_url("https://www.cnn.com/article")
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

    result = CaptainService.fetch_article("https://www.washingtonpost.com/article")

    assert_equal "Test Article", result[:title]
    assert_equal "Jane Doe", result[:author]
    assert_equal "2026-02-07", result[:date]
    assert_equal 5000, result[:chars]
    assert_includes result[:content], "Full article content"
    assert_equal "washpost", result[:dataset]
  end

  test "fetch_article handles URL with query params" do
    stub_response = {
      "dataset" => "washpost",
      "url" => "https://www.washingtonpost.com/article?utm_source=foo&ref=bar",
      "title" => "Article With Params",
      "content" => "Content here"
    }

    stub_faraday_get(200, stub_response)

    result = CaptainService.fetch_article("https://www.washingtonpost.com/article?utm_source=foo&ref=bar")

    assert_equal "Article With Params", result[:title]
  end

  test "fetch_article raises ClientError for unsupported URL" do
    assert_raises(CaptainService::ClientError) do
      CaptainService.fetch_article("https://www.cnn.com/article")
    end
  end

  test "fetch_article raises ClientError on 401" do
    stub_faraday_get(401, { "error" => "unauthorized" })

    assert_raises(CaptainService::ClientError) do
      CaptainService.fetch_article("https://www.washingtonpost.com/article")
    end
  end

  test "fetch_article raises ServerError on 503" do
    stub_faraday_get(503, { "error" => "unavailable" })

    assert_raises(CaptainService::ServerError) do
      CaptainService.fetch_article("https://www.washingtonpost.com/article")
    end
  end

  test "fetch_article raises Error when response has error field" do
    stub_faraday_get(200, { "error" => "Article not found" })

    assert_raises(CaptainService::Error) do
      CaptainService.fetch_article("https://www.washingtonpost.com/article")
    end
  end

  # --- search ---

  test "search returns parsed results" do
    stub_response = {
      "dataset" => "washpost",
      "query" => "housing california",
      "results" => [
        { "title" => "Housing Crisis", "url" => "https://washingtonpost.com/housing", "snippet" => "A look at...", "date" => "2026-02-01", "source" => "washpost" },
        { "title" => "CA Zoning", "url" => "https://washingtonpost.com/zoning", "snippet" => "New laws...", "date" => "2026-01-15", "source" => "washpost" }
      ],
      "total_results" => 2,
      "limit" => 10
    }

    stub_faraday_get(200, stub_response)

    result = CaptainService.search("washpost", "housing california", limit: 10)

    assert_equal 2, result[:results].size
    assert_equal "Housing Crisis", result[:results][0][:title]
    assert_equal "CA Zoning", result[:results][1][:title]
    assert_equal 2, result[:total_results]
  end

  test "search raises ClientError for unknown dataset" do
    assert_raises(CaptainService::ClientError) do
      CaptainService.search("foxnews", "test query")
    end
  end

  # --- search_all ---

  test "search_all combines results from all datasets" do
    stub_response = {
      "results" => [
        { "title" => "Article 1", "url" => "https://example.com/1", "snippet" => "...", "date" => "2026-02-01" }
      ],
      "total_results" => 1,
      "query" => "test"
    }

    stub_faraday_get(200, stub_response)

    result = CaptainService.search_all("housing", limit_per_dataset: 3)

    # 3 datasets, each returning 1 result
    assert_equal 3, result[:results].size
    assert_empty result[:errors]
  end

  test "search_all returns partial results when one dataset fails" do
    success_body = {
      "results" => [{ "title" => "Article", "url" => "https://example.com/1" }],
      "total_results" => 1, "query" => "test"
    }
    error_body = { "error" => "unavailable" }

    success_response = stub(status: 200, body: success_body)
    error_response = stub(status: 503, body: error_body)

    # washpost succeeds, nytimes fails (503), sfstandard succeeds
    connection = stub
    connection.stubs(:get)
      .returns(success_response)
      .then.returns(error_response)
      .then.returns(success_response)
    CaptainService.stubs(:connection).returns(connection)

    result = CaptainService.search_all("test", limit_per_dataset: 1)

    assert_equal 2, result[:results].size
    assert_equal 1, result[:errors].size
    assert_includes result[:errors].first, "nytimes"
  end

  test "search_all raises when all datasets fail" do
    error_response = stub(status: 503, body: { "error" => "unavailable" })
    connection = stub
    connection.stubs(:get).returns(error_response)
    CaptainService.stubs(:connection).returns(connection)

    error = assert_raises(CaptainService::Error) do
      CaptainService.search_all("test", limit_per_dataset: 1)
    end
    assert_includes error.message, "All datasets failed"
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

    result = CaptainService.search("washpost", "test", limit: 1)

    assert_equal 1, result[:results].size
    assert_equal 2, call_count
  end

  private

  def stub_faraday_get(status, body)
    response = stub(status: status, body: body, headers: {})
    connection = stub
    connection.stubs(:get).returns(response)
    CaptainService.stubs(:connection).returns(connection)
  end
end
