require "test_helper"

class ApiUsageTrackingTest < ActiveSupport::TestCase
  # The test_helper globally stubs external services. We need to unstub them
  # so our tracking code actually runs.
  setup do
    FirecrawlService.unstub(:scrape)
    ExaService.any_instance.unstub(:search)
    EmbeddingService.unstub(:embed)
    EmbeddingService.unstub(:embed_batch)
    GoogleVisionService.any_instance.unstub(:detect_text)
  end

  # ─────────────────────────────────────────────────────────
  # FirecrawlService
  # ─────────────────────────────────────────────────────────

  test "FirecrawlService.scrape calls track! on success" do
    mock_result = stub(
      success?: true,
      metadata: { "title" => "Test", "source_url" => "https://example.com" },
      markdown: "# Test content"
    )
    mock_response = stub(success?: true, result: mock_result)
    mock_request = stub
    mock_request.stubs(:submit).returns(mock_response)
    Firecrawl::ScrapeRequest.stubs(:new).returns(mock_request)

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "firecrawl", operation: "scrape", status: "success")
    ).returns(true)

    FirecrawlService.scrape("https://example.com")
  end

  test "FirecrawlService.scrape calls track! on error" do
    mock_result = stub(success?: false, error_description: "Not found")
    mock_response = stub(success?: true, result: mock_result, status_code: 404, code: nil)
    mock_request = stub
    mock_request.stubs(:submit).returns(mock_response)
    Firecrawl::ScrapeRequest.stubs(:new).returns(mock_request)

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "firecrawl", operation: "scrape", status: "error")
    ).returns(true)

    FirecrawlService.scrape("https://example.com") rescue nil
  end

  # ─────────────────────────────────────────────────────────
  # ExaService
  # ─────────────────────────────────────────────────────────

  test "ExaService#search calls track! on success" do
    service = ExaService.new
    mock_conn = stub
    mock_response = stub(status: 200, body: { "results" => [{ "title" => "Test", "url" => "https://example.com" }] })
    mock_conn.stubs(:post).returns(mock_response)
    service.instance_variable_set(:@connection, mock_conn)

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "exa", operation: "search", status: "success")
    ).returns(true)

    service.search(query: "test query")
  end

  test "ExaService#search calls track! on error" do
    service = ExaService.new
    mock_conn = stub
    mock_response = stub(status: 500, body: "Server error")
    mock_conn.stubs(:post).returns(mock_response)
    service.instance_variable_set(:@connection, mock_conn)

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "exa", operation: "search", status: "error")
    ).returns(true)

    service.search(query: "test query") rescue nil
  end

  # ─────────────────────────────────────────────────────────
  # EmbeddingService
  # ─────────────────────────────────────────────────────────

  test "EmbeddingService.embed calls track! with model and cost" do
    mock_client = stub
    mock_client.stubs(:embeddings).returns({
      "data" => [{ "embedding" => [0.1, 0.2, 0.3], "index" => 0 }],
      "usage" => { "total_tokens" => 50 }
    })
    EmbeddingService.stubs(:build_client).returns(mock_client)
    EmbeddingService.stubs(:available_keys).returns([{ name: "primary", key: "test-key" }])

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "embedding", operation: "embed", model: "text-embedding-3-large", input_tokens: 50)
    ).returns(true)

    EmbeddingService.embed("Hello world")
  end

  test "EmbeddingService.embed_batch calls track! with batch metadata" do
    mock_client = stub
    mock_client.stubs(:embeddings).returns({
      "data" => [
        { "embedding" => [0.1, 0.2], "index" => 0 },
        { "embedding" => [0.3, 0.4], "index" => 1 }
      ],
      "usage" => { "total_tokens" => 100 }
    })
    EmbeddingService.stubs(:build_client).returns(mock_client)
    EmbeddingService.stubs(:available_keys).returns([{ name: "primary", key: "test-key" }])

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "embedding", operation: "embed_batch")
    ).returns(true)

    EmbeddingService.embed_batch(["Hello", "World"])
  end

  # ─────────────────────────────────────────────────────────
  # GoogleVisionService
  # ─────────────────────────────────────────────────────────

  test "GoogleVisionService#detect_text calls track! on success" do
    service = GoogleVisionService.new
    service.instance_variable_set(:@api_key, "test-key")

    mock_response = {
      "responses" => [{
        "fullTextAnnotation" => {
          "text" => "Hello World",
          "pages" => []
        }
      }]
    }
    service.stubs(:call_api_with_retry).returns(mock_response)

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "vision", operation: "detect_text", status: "success")
    ).returns(true)

    service.detect_text(image_data: "base64data", image_width: 100, image_height: 100)
  end

  # ─────────────────────────────────────────────────────────
  # MistralOcrService
  # ─────────────────────────────────────────────────────────

  test "MistralOcrService#extract_from_url calls track! on success" do
    service = MistralOcrService.new
    service.instance_variable_set(:@api_key, "test-key")
    service.stubs(:call_ocr_api_with_retry).returns({
      success: true, text: "Extracted text", pages: 3, images: []
    })

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "ocr", operation: "extract", status: "success")
    ).returns(true)

    service.extract_from_url("https://example.com/doc.pdf")
  end

  test "MistralOcrService#extract_from_url calls track! on failure" do
    service = MistralOcrService.new
    service.instance_variable_set(:@api_key, "test-key")
    service.stubs(:call_ocr_api_with_retry).returns({
      success: false, error: "Bad request"
    })

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "ocr", operation: "extract", status: "error")
    ).returns(true)

    service.extract_from_url("https://example.com/doc.pdf")
  end

  # ─────────────────────────────────────────────────────────
  # XApiService (batch-level)
  # ─────────────────────────────────────────────────────────

  test "XApiService#search_user_tweets calls track! with batch metadata" do
    service = XApiService.new(bearer_token: "test-token")
    service.stubs(:make_request).returns({ "data" => [], "meta" => {} })

    ApiUsageLog.expects(:track!).with(
      has_entries(service: "x_api", operation: "search_user_tweets", status: "success")
    ).returns(true)

    service.search_user_tweets(username: "testuser")
  end
end
