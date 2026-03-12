require "test_helper"

class PerplexityServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub global test_helper stubs — we test at the connection level
    PerplexityService.unstub(:search_for_sources)
    PerplexityService.unstub(:verify_claim)
    PerplexityService.unstub(:search_for_writer_articles)
    # Clear memoized state between tests
    PerplexityService.instance_variable_set(:@api_key, nil)
    PerplexityService.instance_variable_set(:@connection, nil)
  end

  # --- verify_claim: happy path ---

  test "verify_claim returns answer and citations" do
    stub_perplexity_post(200, {
      "choices" => [{ "message" => { "content" => "This claim is TRUE. OpenAI does restrict OAuth scopes." } }],
      "citations" => ["https://openai.com/docs/oauth", "https://example.com/article"],
      "usage" => { "prompt_tokens" => 50, "completion_tokens" => 30 }
    })

    result = PerplexityService.verify_claim("OpenAI restricts OAuth scopes")

    assert_equal "This claim is TRUE. OpenAI does restrict OAuth scopes.", result[:answer]
    assert_equal 2, result[:citations].size
    assert_equal "https://openai.com/docs/oauth", result[:citations].first
    assert_equal 50, result[:usage]["prompt_tokens"]
  end

  test "verify_claim includes context in prompt when provided" do
    captured_body = nil
    stub_perplexity_post(200, {
      "choices" => [{ "message" => { "content" => "Verified." } }],
      "citations" => []
    }) do |body|
      captured_body = body
    end

    PerplexityService.verify_claim("Some claim", context: "In the article about AI policy")

    assert_includes captured_body[:messages].last[:content], "Context: In the article about AI policy"
  end

  # --- verify_claim: error handling ---

  test "verify_claim handles malformed response gracefully" do
    stub_perplexity_post(200, { "unexpected" => "shape" })

    result = PerplexityService.verify_claim("Some claim")

    assert_equal "", result[:answer]
    assert_empty result[:citations]
  end

  test "verify_claim handles nil citations" do
    stub_perplexity_post(200, {
      "choices" => [{ "message" => { "content" => "Cannot verify." } }],
      "citations" => nil
    })

    result = PerplexityService.verify_claim("Some claim")

    assert_equal "Cannot verify.", result[:answer]
    assert_empty result[:citations]
  end

  test "verify_claim returns empty on timeout" do
    connection = stub
    connection.stubs(:post).raises(Faraday::TimeoutError.new("timeout"))
    PerplexityService.stubs(:connection).returns(connection)
    PerplexityService.stubs(:sleep)

    result = PerplexityService.verify_claim("Some claim")

    assert_equal "", result[:answer]
    assert_empty result[:citations]
  end

  test "verify_claim raises on blank claim" do
    assert_raises(PerplexityService::Error) { PerplexityService.verify_claim("") }
    assert_raises(PerplexityService::Error) { PerplexityService.verify_claim(nil) }
  end

  # --- retry logic ---

  test "retries on 429 then succeeds" do
    call_count = 0
    connection = stub
    connection.stubs(:post).with { |*_|
      call_count += 1
      true
    }.returns(
      # First two calls return 429, third succeeds
      stub(status: 429, body: {}, headers: { "retry-after" => "1" }),
      stub(status: 429, body: {}, headers: { "retry-after" => "1" }),
      stub(status: 200, body: {
        "choices" => [{ "message" => { "content" => "Answer after retry." } }],
        "citations" => ["https://example.com"],
        "usage" => {}
      }, headers: {})
    )
    PerplexityService.stubs(:connection).returns(connection)
    PerplexityService.stubs(:sleep)

    result = PerplexityService.verify_claim("Test claim")

    assert_equal "Answer after retry.", result[:answer]
    assert_equal 3, call_count
  end

  test "raises after max retries exhausted on 429" do
    connection = stub
    connection.stubs(:post).returns(
      stub(status: 429, body: {}, headers: {})
    )
    PerplexityService.stubs(:connection).returns(connection)
    PerplexityService.stubs(:sleep)

    assert_raises(PerplexityService::RateLimitError) do
      PerplexityService.verify_claim("Test claim")
    end
  end

  # --- available? ---

  test "available? returns true when API key present" do
    Rails.application.credentials.stubs(:dig).with(:perplexity, :api_key).returns("pplx-test-key")

    assert PerplexityService.available?
  end

  test "available? returns false when API key missing" do
    Rails.application.credentials.stubs(:dig).with(:perplexity, :api_key).returns(nil)
    ENV.stubs(:[]).with("PERPLEXITY_API_KEY").returns(nil)

    refute PerplexityService.available?
  end

  # --- search_for_writer_articles ---

  test "search_for_writer_articles uses sonar-pro model" do
    captured_body = nil
    stub_perplexity_post(200, {
      "choices" => [{ "message" => { "content" => "Paul Graham has written extensively..." } }],
      "citations" => ["https://paulgraham.com/ds.html"],
      "usage" => { "prompt_tokens" => 80, "completion_tokens" => 200 }
    }) do |body|
      captured_body = body
    end

    result = PerplexityService.search_for_writer_articles("Find articles by Paul Graham")

    assert_equal "sonar-pro", captured_body[:model]
    assert_equal "Paul Graham has written extensively...", result[:answer]
    assert_equal ["https://paulgraham.com/ds.html"], result[:citations]
  end

  test "search_for_writer_articles includes web_search_options with high context" do
    captured_body = nil
    stub_perplexity_post(200, {
      "choices" => [{ "message" => { "content" => "Results." } }],
      "citations" => [],
      "usage" => {}
    }) do |body|
      captured_body = body
    end

    PerplexityService.search_for_writer_articles("Find articles by Paul Graham")

    assert_equal({ search_context_size: "high" }, captured_body[:web_search_options])
  end

  test "search_for_writer_articles uses WRITER_DISCOVERY_PROMPT" do
    captured_body = nil
    stub_perplexity_post(200, {
      "choices" => [{ "message" => { "content" => "Results." } }],
      "citations" => [],
      "usage" => {}
    }) do |body|
      captured_body = body
    end

    PerplexityService.search_for_writer_articles("Find articles by Paul Graham")

    system_msg = captured_body[:messages].find { |m| m[:role] == "system" }
    assert_includes system_msg[:content], "writing sample researcher"
    assert_includes system_msg[:content], "INDIVIDUAL articles"
  end

  test "search_for_writer_articles raises on blank query" do
    assert_raises(PerplexityService::Error) { PerplexityService.search_for_writer_articles("") }
    assert_raises(PerplexityService::Error) { PerplexityService.search_for_writer_articles(nil) }
  end

  # --- client error ---

  test "raises Error on 400 client error" do
    stub_perplexity_post(400, { "error" => "bad request" })

    assert_raises(PerplexityService::Error) do
      PerplexityService.verify_claim("Test claim")
    end
  end

  private

  def stub_perplexity_post(status, body, &block)
    response = stub(status: status, body: body, headers: {})
    connection = stub
    if block
      # Mocha's .with block doesn't receive Ruby block args, so use define_singleton_method
      connection.define_singleton_method(:post) do |*_args, &req_block|
        req = OpenStruct.new
        req_block&.call(req)
        block.call(req.body) if req.body
        response
      end
    else
      connection.stubs(:post).returns(response)
    end
    PerplexityService.stubs(:connection).returns(connection)
  end
end
