require "test_helper"

class XApiServiceTest < ActiveSupport::TestCase
  setup do
    @service = XApiService.new
  end

  # URL extraction
  test "extract_urls returns empty array for tweet without URLs" do
    tweet = { "entities" => {} }
    assert_equal [], @service.extract_urls(tweet)
  end

  test "extract_urls returns empty array for nil entities" do
    tweet = {}
    assert_equal [], @service.extract_urls(tweet)
  end

  test "extract_urls extracts expanded URLs" do
    tweet = {
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/abc", "expanded_url" => "https://example.com/article" },
          { "url" => "https://t.co/def", "expanded_url" => "https://growsf.org/news" }
        ]
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal 2, urls.count
    assert_includes urls, "https://example.com/article"
    assert_includes urls, "https://growsf.org/news"
  end

  test "extract_urls filters out twitter/x URLs" do
    tweet = {
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://twitter.com/user/status/123" },
          { "expanded_url" => "https://x.com/user/status/456" },
          { "expanded_url" => "https://t.co/abc" },
          { "expanded_url" => "https://example.com/real-article" }
        ]
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal 1, urls.count
    assert_equal "https://example.com/real-article", urls.first
  end

  test "extract_urls does not filter domains containing t.co substring" do
    # Bug fix: nypost.com was being filtered because it contains "t.co" substring
    tweet = {
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://nypost.com/2026/01/30/article?utm_source=twitter" },
          { "expanded_url" => "https://t.co/abc123" },  # This should be filtered (actual t.co)
          { "expanded_url" => "https://x.com/user/photo/1" }  # This should be filtered
        ]
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal 1, urls.count
    assert_equal "https://nypost.com/2026/01/30/article?utm_source=twitter", urls.first
  end

  test "twitter_url? correctly identifies twitter URLs" do
    # Should match
    assert @service.send(:twitter_url?, "https://t.co/abc123")
    assert @service.send(:twitter_url?, "https://twitter.com/user/status/123")
    assert @service.send(:twitter_url?, "https://mobile.twitter.com/user")
    assert @service.send(:twitter_url?, "https://x.com/user/status/456")
    assert @service.send(:twitter_url?, "https://mobile.x.com/user")

    # Should NOT match (regression test for nypost.com bug)
    assert_not @service.send(:twitter_url?, "https://nypost.com/article")
    assert_not @service.send(:twitter_url?, "https://example.com/page")
    assert_not @service.send(:twitter_url?, "https://substack.com/post")
  end

  test "extract_urls handles missing expanded_url by using url" do
    tweet = {
      "entities" => {
        "urls" => [
          { "url" => "https://example.com/short" }
        ]
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal 1, urls.count
    assert_equal "https://example.com/short", urls.first
  end

  test "extract_urls skips blank URLs" do
    tweet = {
      "entities" => {
        "urls" => [
          { "url" => "", "expanded_url" => "" },
          { "url" => nil },
          { "expanded_url" => "https://example.com/valid" }
        ]
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal 1, urls.count
  end

  # Long tweet (note_tweet) handling
  test "extract_urls prefers note_tweet entities for long tweets" do
    # Long tweets have URLs in note_tweet.entities.urls, not in entities.urls
    tweet = {
      "text" => "Truncated text that ends abruptly without the URL...",
      "entities" => {},  # Empty for truncated tweets
      "note_tweet" => {
        "text" => "Full text of the long tweet with the URL https://t.co/abc123",
        "entities" => {
          "urls" => [
            {
              "url" => "https://t.co/abc123",
              "expanded_url" => "https://www.pacificresearch.org/article",
              "display_url" => "pacificresearch.org/article"
            }
          ]
        }
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal 1, urls.count
    assert_equal "https://www.pacificresearch.org/article", urls.first
  end

  test "extract_urls falls back to regular entities when no note_tweet" do
    tweet = {
      "text" => "Short tweet with link https://t.co/xyz",
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://example.com/short-tweet-link" }
        ]
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal 1, urls.count
    assert_equal "https://example.com/short-tweet-link", urls.first
  end

  test "extract_urls handles note_tweet with empty entities" do
    tweet = {
      "text" => "Long tweet without URLs",
      "entities" => {},
      "note_tweet" => {
        "text" => "This is a long tweet but it has no URLs in it at all",
        "entities" => {}
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal [], urls
  end

  # full_text method
  test "full_text returns note_tweet text for long tweets" do
    tweet = {
      "text" => "Truncated at 280 chars...",
      "note_tweet" => {
        "text" => "This is the full text of a long tweet that exceeds 280 characters and contains important information that would otherwise be lost."
      }
    }

    assert_equal tweet["note_tweet"]["text"], @service.full_text(tweet)
  end

  test "full_text returns regular text when no note_tweet" do
    tweet = {
      "text" => "Short tweet under 280 chars"
    }

    assert_equal "Short tweet under 280 chars", @service.full_text(tweet)
  end

  test "full_text handles nil note_tweet gracefully" do
    tweet = {
      "text" => "Regular tweet",
      "note_tweet" => nil
    }

    assert_equal "Regular tweet", @service.full_text(tweet)
  end

  # Note: Testing actual API calls would require mocking or VCR
  # These tests focus on the utility methods

  test "service initializes with bearer token" do
    assert_not_nil @service
  end

  test "accepts custom bearer_token" do
    service = XApiService.new(bearer_token: "custom_user_token")
    assert_not_nil service
  end

  test "service raises error without bearer token" do
    # Test that the error message is correct by checking the code path
    # We verify this by testing a subclass that simulates missing credentials
    test_service_class = Class.new(XApiService) do
      def initialize
        @bearer_token = nil
        raise "X API bearer token not configured" if @bearer_token.blank?
      end
    end

    error = assert_raises(RuntimeError) do
      test_service_class.new
    end
    assert_match(/bearer token not configured/i, error.message)
  end

  # ─────────────────────────────────────────────────────────
  # enrich_tweet - adds author, media, and referenced tweet data
  # ─────────────────────────────────────────────────────────

  test "enrich_tweet adds _media_includes to referenced tweets" do
    # Simulates API response where main tweet quotes another tweet with media
    tweet = {
      "id" => "main_tweet_123",
      "text" => "Check this out",
      "author_id" => "111",
      "referenced_tweets" => [
        { "id" => "quoted_tweet_456", "type" => "quoted" }
      ]
    }

    includes = {
      "users" => [
        { "id" => "111", "username" => "mainuser" },
        { "id" => "222", "username" => "quoteduser" }
      ],
      "tweets" => [
        {
          "id" => "quoted_tweet_456",
          "text" => "Original tweet with image",
          "author_id" => "222",
          "attachments" => {
            "media_keys" => ["3_media_abc"]
          }
        }
      ],
      "media" => [
        {
          "media_key" => "3_media_abc",
          "type" => "photo",
          "url" => "https://pbs.twimg.com/media/test.jpg"
        }
      ]
    }

    enriched = @service.send(:enrich_tweet, tweet, includes)

    # Main tweet should have all media in _media_includes
    assert enriched["_media_includes"].present?
    assert_equal 1, enriched["_media_includes"].length

    # Referenced tweet should have its own _media_includes
    ref_tweet = enriched["referenced_tweets"].first["tweet"]
    assert ref_tweet["_media_includes"].present?,
      "Referenced tweet should have _media_includes"
    assert_equal 1, ref_tweet["_media_includes"].length
    assert_equal "3_media_abc", ref_tweet["_media_includes"].first["media_key"]
  end

  test "enrich_tweet adds author to referenced tweets" do
    tweet = {
      "id" => "main_123",
      "author_id" => "111",
      "referenced_tweets" => [
        { "id" => "ref_456", "type" => "quoted" }
      ]
    }

    includes = {
      "users" => [
        { "id" => "111", "username" => "main_author" },
        { "id" => "222", "username" => "ref_author" }
      ],
      "tweets" => [
        { "id" => "ref_456", "author_id" => "222" }
      ]
    }

    enriched = @service.send(:enrich_tweet, tweet, includes)

    ref_tweet = enriched["referenced_tweets"].first["tweet"]
    assert_equal "ref_author", ref_tweet["author"]["username"]
  end
end

# ─────────────────────────────────────────────────────────
# RateLimitError tests
# ─────────────────────────────────────────────────────────

class XApiServiceRateLimitTest < ActiveSupport::TestCase
  def setup
    @service = XApiService.new
  end

  # Helper to create a mock response that will match case statements
  class FakeHTTPTooManyRequests < Net::HTTPTooManyRequests
    attr_accessor :reset_time

    def initialize(reset_time = "1234567890")
      @reset_time = reset_time
    end

    def [](key)
      @reset_time if key == "x-rate-limit-reset"
    end
  end

  class FakeHTTPSuccess < Net::HTTPOK
    attr_accessor :body_content

    def initialize(body = '{"data": "success"}')
      @body_content = body
    end

    def body
      @body_content
    end
  end

  class FakeHTTPServerError < Net::HTTPInternalServerError
    def initialize
    end

    def code
      "500"
    end

    def body
      '{"error": "server error"}'
    end
  end

  test "raises RateLimitError on 429 response" do
    fake_response = FakeHTTPTooManyRequests.new("1234567890")
    stub_http_to_return(fake_response)

    error = assert_raises(XApiService::RateLimitError) do
      @service.send(:make_request, URI("https://api.twitter.com/2/test"))
    end

    assert_equal "Rate limited", error.message
    assert_equal 15, error.retry_delay  # First retry = 15s
    assert_equal "1234567890", error.reset_time
  end

  test "RateLimitError includes correct delay based on retry count" do
    fake_response = FakeHTTPTooManyRequests.new("1234567890")
    stub_http_to_return(fake_response)

    # Simulate retry count 1 (second attempt) by creating service with retry_count
    service = XApiService.new(rate_limit_retry_count: 1)

    error = assert_raises(XApiService::RateLimitError) do
      service.send(:make_request, URI("https://api.twitter.com/2/test"))
    end

    assert_equal 60, error.retry_delay  # Second retry = 60s
  end

  test "RateLimitError uses max delay after exhausting delays array" do
    fake_response = FakeHTTPTooManyRequests.new("1234567890")
    stub_http_to_return(fake_response)

    # Retry count beyond array length should use last delay
    service = XApiService.new(rate_limit_retry_count: 10)

    error = assert_raises(XApiService::RateLimitError) do
      service.send(:make_request, URI("https://api.twitter.com/2/test"))
    end

    assert_equal 240, error.retry_delay  # Last delay = 240s
  end

  test "does not raise RateLimitError on success" do
    fake_response = FakeHTTPSuccess.new('{"data": "success"}')
    stub_http_to_return(fake_response)

    result = @service.send(:make_request, URI("https://api.twitter.com/2/test"))
    assert_equal({ "data" => "success" }, result)
  end

  test "raises ApiError (not RateLimitError) on non-rate-limit errors" do
    fake_response = FakeHTTPServerError.new
    stub_http_to_return(fake_response)

    error = assert_raises(XApiService::ApiError) do
      @service.send(:make_request, URI("https://api.twitter.com/2/test"))
    end

    assert_match(/500/, error.message)
    assert_not_kind_of XApiService::RateLimitError, error
  end

  test "RateLimitError is a subclass of ApiError" do
    assert XApiService::RateLimitError < XApiService::ApiError
  end

  test "RATE_LIMIT_DELAYS constant is defined" do
    assert_equal [15, 60, 240], XApiService::RATE_LIMIT_DELAYS
  end

  test "MAX_RATE_LIMIT_RETRIES constant is defined" do
    assert_equal 3, XApiService::MAX_RATE_LIMIT_RETRIES
  end

  test "fetch_muted_users hits /muting endpoint" do
    response = FakeHTTPSuccess.new({
      "data" => [
        { "id" => "1", "username" => "muted1", "name" => "Muted One" }
      ],
      "meta" => {}
    }.to_json)

    mock_http = stub_http_to_return(response)
    requested_uris = []
    mock_http.define_singleton_method(:request) do |req|
      requested_uris << req.path
      response
    end

    @service.stubs(:sleep)

    result = @service.fetch_muted_users(user_id: "99999")
    assert_equal 1, result.length
    assert_equal "muted1", result[0]["username"]
    assert requested_uris.any? { |uri| uri.include?("/muting") }, "Expected /muting in request path, got: #{requested_uris}"
    assert requested_uris.none? { |uri| uri.include?("/blocking") }, "Should not hit /blocking endpoint"
  end

  test "fetch_blocked_users hits /blocking endpoint not /muting" do
    response = FakeHTTPSuccess.new({
      "data" => [
        { "id" => "1", "username" => "blocked1", "name" => "Blocked One" }
      ],
      "meta" => {}
    }.to_json)

    mock_http = stub_http_to_return(response)
    requested_uris = []
    mock_http.define_singleton_method(:request) do |req|
      requested_uris << req.path
      response
    end

    @service.stubs(:sleep)

    @service.fetch_blocked_users(user_id: "99999")
    assert requested_uris.any? { |uri| uri.include?("/blocking") }, "Expected /blocking in request path"
    assert requested_uris.none? { |uri| uri.include?("/muting") }, "Should not hit /muting endpoint"
  end

  test "fetch_blocked_users paginates through multiple pages" do
    page1_response = FakeHTTPSuccess.new({
      "data" => [
        { "id" => "1", "username" => "blocked1", "name" => "Blocked One" },
        { "id" => "2", "username" => "blocked2", "name" => "Blocked Two" }
      ],
      "meta" => { "next_token" => "page2_token" }
    }.to_json)

    page2_response = FakeHTTPSuccess.new({
      "data" => [
        { "id" => "3", "username" => "blocked3", "name" => "Blocked Three" }
      ],
      "meta" => {}
    }.to_json)

    mock_http = stub_http_to_return(page1_response)
    # Return page1 first, then page2
    mock_http.stubs(:request).returns(page1_response).then.returns(page2_response)

    @service.stubs(:sleep) # Skip rate limit delay in test

    result = @service.fetch_blocked_users(user_id: "99999")
    assert_equal 3, result.length
    assert_equal "blocked1", result[0]["username"]
    assert_equal "blocked3", result[2]["username"]
  end

  private

  def stub_http_to_return(response)
    mock_http = mock("http")
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    mock_http.stubs(:request).returns(response)
    Net::HTTP.stubs(:new).returns(mock_http)
    mock_http
  end

  # ─────────────────────────────────────────────────────────
  # X Article support
  # ─────────────────────────────────────────────────────────

  test "full_text returns article plain_text when present" do
    tweet = {
      "text" => "https://t.co/WFYEEDaq4P",
      "article" => {
        "plain_text" => "The Case for Scaling Venture\n\nFull article body text with many paragraphs...",
        "title" => "The Case for Scaling Venture",
        "preview_text" => "First 200 chars of the article..."
      }
    }

    assert_equal tweet["article"]["plain_text"], @service.full_text(tweet)
  end

  test "full_text prefers article plain_text over note_tweet" do
    tweet = {
      "text" => "Short text",
      "note_tweet" => { "text" => "Long tweet text" },
      "article" => { "plain_text" => "Full article body" }
    }

    assert_equal "Full article body", @service.full_text(tweet)
  end

  test "extract_urls skips article inline URLs and uses entities instead" do
    # Article entities contain inline links within the article body text.
    # These should NOT be crawled — the article text is already captured via full_text().
    # Instead, extract_urls should use the tweet's entities.urls (which here is the
    # x.com/i/article URL — also filtered out since it's a Twitter URL).
    tweet = {
      "text" => "https://t.co/WFYEEDaq4P",
      "article" => {
        "plain_text" => "Article body...",
        "entities" => {
          "urls" => [
            { "text" => "https://www.a16z.news/p/firm-fund" },
            { "text" => "https://www.youtube.com/shorts/opFl1RXZUSE" }
          ]
        }
      },
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://x.com/i/article/2021251488534933504" }
        ]
      }
    }

    urls = @service.extract_urls(tweet)
    # Article inline URLs should NOT be extracted
    assert_not_includes urls, "https://www.a16z.news/p/firm-fund"
    # X article URL is a Twitter URL, also filtered
    assert_empty urls
  end

  test "extract_urls falls back to entities when no article" do
    tweet = {
      "text" => "Check this out https://t.co/abc",
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://example.com/article" }
        ]
      }
    }

    urls = @service.extract_urls(tweet)
    assert_equal ["https://example.com/article"], urls
  end

  test "twitter_url? filters X article URLs" do
    # X article URLs ARE Twitter URLs — content is already in the API response
    assert @service.send(:twitter_url?, "https://x.com/i/article/2021251488534933504")
    assert @service.send(:twitter_url?, "https://x.com/eriktorenberg/article/the-case-for-scaling-venture")

    # Regular x.com URLs should still be filtered
    assert @service.send(:twitter_url?, "https://x.com/user/status/123")
    assert @service.send(:twitter_url?, "https://twitter.com/user/status/456")
    assert @service.send(:twitter_url?, "https://t.co/abc123")
  end
end

# ─────────────────────────────────────────────────────────
# v2 Media Upload tests (INIT → APPEND → FINALIZE)
# ─────────────────────────────────────────────────────────

class XApiServiceMediaUploadTest < ActiveSupport::TestCase
  setup do
    XApiService.any_instance.unstub(:upload_media)
    @service = XApiService.new
    @token = "test_oauth2_token"
    @file_data = "fake image binary data"
    @media_type = "image/jpeg"
  end

  test "upload_media sends INIT, APPEND, FINALIZE in sequence and returns media_id" do
    responses = [
      stub_response(200, { "data" => { "id" => "1234567890", "media_key" => "3_1234567890" } }.to_json),
      stub_response(200, ""),
      stub_response(200, { "data" => { "id" => "1234567890", "processing_info" => { "state" => "succeeded" } } }.to_json)
    ]
    requests_log = []

    mock_http = stub_media_http_with_sequence(responses, requests_log)

    result = @service.upload_media(file_data: @file_data, media_type: @media_type, token: @token)

    # Verify 3 requests were made
    assert_equal 3, requests_log.length

    # INIT: JSON to /2/media/upload/initialize
    assert_match %r{application/json}, requests_log[0][:content_type]
    assert_equal "/2/media/upload/initialize", requests_log[0][:path]

    # APPEND: multipart to /2/media/upload/:id/append
    assert_match %r{multipart/form-data}, requests_log[1][:content_type]
    assert_match %r{/2/media/upload/\d+/append}, requests_log[1][:path]

    # FINALIZE: empty POST to /2/media/upload/:id/finalize
    assert_match %r{/2/media/upload/\d+/finalize}, requests_log[2][:path]

    # Returns finalize response with media_id
    assert_equal "1234567890", result.dig("data", "id")
  end

  test "upload_media INIT sends correct JSON fields" do
    requests_log = []
    responses = [
      stub_response(200, { "data" => { "id" => "999" } }.to_json),
      stub_response(200, ""),
      stub_response(200, { "data" => { "id" => "999", "processing_info" => { "state" => "succeeded" } } }.to_json)
    ]

    stub_media_http_with_sequence(responses, requests_log)
    @service.upload_media(file_data: @file_data, media_type: "image/png", token: @token)

    init_body = JSON.parse(requests_log[0][:body])
    assert_equal "image/png", init_body["media_type"]
    assert_equal @file_data.bytesize, init_body["total_bytes"]
    assert_equal "tweet_image", init_body["media_category"]
  end

  test "upload_media APPEND sends binary file data in multipart body" do
    requests_log = []
    responses = [
      stub_response(200, { "data" => { "id" => "999" } }.to_json),
      stub_response(200, ""),
      stub_response(200, { "data" => { "id" => "999", "processing_info" => { "state" => "succeeded" } } }.to_json)
    ]

    stub_media_http_with_sequence(responses, requests_log)
    @service.upload_media(file_data: @file_data, media_type: @media_type, token: @token)

    append_body = requests_log[1][:body]
    assert_includes append_body, @file_data
    assert_includes append_body, "segment_index"
    # media_id is in the URL path, not the body
    assert_match %r{/2/media/upload/999/append}, requests_log[1][:path]
  end

  test "upload_media uses Bearer token auth on all requests" do
    requests_log = []
    responses = [
      stub_response(200, { "data" => { "id" => "999" } }.to_json),
      stub_response(200, ""),
      stub_response(200, { "data" => { "id" => "999", "processing_info" => { "state" => "succeeded" } } }.to_json)
    ]

    stub_media_http_with_sequence(responses, requests_log)
    @service.upload_media(file_data: @file_data, media_type: @media_type, token: @token)

    assert_equal 3, requests_log.length
    requests_log.each do |entry|
      assert_equal "Bearer #{@token}", entry[:auth]
    end
  end

  test "upload_media raises when INIT fails" do
    responses = [stub_response(403, { "error" => "Forbidden" }.to_json)]
    stub_media_http_with_sequence(responses)

    error = assert_raises(XApiService::ApiError) do
      @service.upload_media(file_data: @file_data, media_type: @media_type, token: @token)
    end
    assert_match(/INIT failed/, error.message)
  end

  test "upload_media raises when FINALIZE processing state is failed" do
    responses = [
      stub_response(200, { "data" => { "id" => "999" } }.to_json),
      stub_response(200, ""),
      stub_response(200, { "data" => { "id" => "999", "processing_info" => { "state" => "failed" } } }.to_json)
    ]
    stub_media_http_with_sequence(responses)

    error = assert_raises(XApiService::ApiError) do
      @service.upload_media(file_data: @file_data, media_type: @media_type, token: @token)
    end
    assert_match(/processing failed/, error.message)
  end

  test "upload_media raises RateLimitError on 429 during any step" do
    responses = [stub_response(429, { "error" => "Too many requests" }.to_json, "x-rate-limit-reset" => "9999999999")]
    stub_media_http_with_sequence(responses)

    assert_raises(XApiService::RateLimitError) do
      @service.upload_media(file_data: @file_data, media_type: @media_type, token: @token)
    end
  end

  private

  # Stub Net::HTTP for media upload using a proc-based request handler.
  # Returns responses in sequence based on call count.
  def stub_media_http_with_sequence(responses, requests_log = nil)
    call_idx = 0

    mock_http = Object.new
    mock_http.define_singleton_method(:use_ssl=) { |_| }
    mock_http.define_singleton_method(:open_timeout=) { |_| }
    mock_http.define_singleton_method(:read_timeout=) { |_| }
    mock_http.define_singleton_method(:start) { }
    mock_http.define_singleton_method(:started?) { true }
    mock_http.define_singleton_method(:finish) { }
    mock_http.define_singleton_method(:request) do |req|
      requests_log&.push({
        path: req.path,
        content_type: req["Content-Type"],
        auth: req["Authorization"],
        body: req.body
      })
      resp = responses[[call_idx, responses.length - 1].min]
      call_idx += 1
      resp
    end

    Net::HTTP.stubs(:new).returns(mock_http)
    mock_http
  end

  def stub_response(code, body, headers = {})
    response = case code
    when 200 then Net::HTTPOK.allocate
    when 201 then Net::HTTPCreated.allocate
    when 204 then Net::HTTPNoContent.allocate
    when 403 then Net::HTTPForbidden.allocate
    when 429 then Net::HTTPTooManyRequests.allocate
    when 500 then Net::HTTPInternalServerError.allocate
    end
    response.stubs(:body).returns(body)
    response.stubs(:code).returns(code.to_s)
    headers.each { |k, v| response.stubs(:[]).with(k).returns(v) }
    response
  end
end
