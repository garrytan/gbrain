require "test_helper"

class OembedServiceTest < ActiveSupport::TestCase
  setup do
    # Remove global stub so we can test the actual service logic
    OembedService.any_instance.unstub(:fetch)
    @service = OembedService.new(verbose: false)
  end

  # === TikTok (no auth) ===

  test "fetches TikTok oEmbed successfully" do
    stub_oembed_response(200, {
      "html" => "<blockquote>TikTok embed</blockquote>",
      "title" => "Check out this video #fyp",
      "author_name" => "garrytan",
      "author_url" => "https://www.tiktok.com/@garrytan",
      "thumbnail_url" => "https://p16-sign.tiktokcdn.com/thumb.jpg",
      "thumbnail_width" => 720,
      "thumbnail_height" => 1280
    })

    result = @service.fetch("https://www.tiktok.com/@garrytan/video/7312345678901234567", platform: :tiktok)

    assert result[:success]
    assert_equal "Check out this video #fyp", result[:title]
    assert_equal "garrytan", result[:author_name]
    assert_includes result[:thumbnail_url], "tiktokcdn.com"
  end

  # === Threads (requires Meta auth) ===

  test "fetches Threads oEmbed successfully" do
    stub_meta_credentials
    stub_oembed_response(200, {
      "html" => "<blockquote>Threads post content</blockquote>",
      "author_name" => "garrytan",
      "thumbnail_url" => "https://scontent.cdninstagram.com/thumb.jpg",
      "provider_name" => "Threads"
    })

    result = @service.fetch("https://www.threads.net/@garrytan/post/CxR7pNbO3Kw", platform: :threads)

    assert result[:success]
    assert_equal "garrytan", result[:author_name]
    assert_equal "Threads", result[:provider_name]
  end

  # === Instagram (requires auth) ===

  test "fetches Instagram oEmbed with auth token" do
    stub_meta_credentials

    stub_oembed_response(200, {
      "html" => "<blockquote>Instagram embed with caption</blockquote>",
      "author_name" => "garrytan",
      "thumbnail_url" => "https://scontent.cdninstagram.com/photo.jpg",
      "thumbnail_width" => 640,
      "thumbnail_height" => 640
    })

    result = @service.fetch("https://www.instagram.com/p/CxR7pNbO3Kw/", platform: :instagram)

    assert result[:success]
    assert_equal "garrytan", result[:author_name]
    assert_equal 640, result[:thumbnail_width]
  end

  test "raises AuthError when Meta credentials not configured for Instagram" do
    Rails.application.credentials.stubs(:dig).with(:meta, :app_id).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:meta, :client_token).returns(nil)
    ENV.stubs(:[]).with("META_APP_ID").returns(nil)
    ENV.stubs(:[]).with("META_CLIENT_TOKEN").returns(nil)

    service = OembedService.new(verbose: false)

    assert_raises(OembedService::AuthError) do
      service.fetch("https://www.instagram.com/p/CxR7pNbO3Kw/", platform: :instagram)
    end
  end

  # === Error handling ===

  test "returns failure for 404 response" do
    stub_oembed_response(404, { "error" => "Not found" })

    result = @service.fetch("https://www.tiktok.com/@user/video/9999999999999999999", platform: :tiktok)

    refute result[:success]
    assert_includes result[:error], "not found"
  end

  test "returns failure for 429 rate limit" do
    stub_oembed_response(429, { "error" => "Too many requests" })

    result = @service.fetch("https://www.tiktok.com/@user/video/7312345678901234567", platform: :tiktok)

    refute result[:success]
    assert_includes result[:error], "Rate limited"
  end

  test "returns failure for 400 bad request" do
    stub_meta_credentials
    stub_oembed_response(400, { "error" => "Invalid URL" })

    result = @service.fetch("https://threads.net/invalid", platform: :threads)

    refute result[:success]
    assert_includes result[:error], "400"
  end

  test "handles timeout gracefully" do
    Faraday::Connection.any_instance.stubs(:get).raises(Faraday::TimeoutError.new("timeout"))

    result = @service.fetch("https://www.tiktok.com/@user/video/7312345678901234567", platform: :tiktok)

    refute result[:success]
    assert_includes result[:error], "Timeout"
  end

  test "handles connection failure gracefully" do
    Faraday::Connection.any_instance.stubs(:get).raises(Faraday::ConnectionFailed.new("refused"))

    result = @service.fetch("https://www.tiktok.com/@user/video/7312345678901234567", platform: :tiktok)

    refute result[:success]
    assert_includes result[:error], "Connection failed"
  end

  test "handles parsing error gracefully" do
    Faraday::Connection.any_instance.stubs(:get).raises(Faraday::ParsingError.new("invalid json"))

    result = @service.fetch("https://www.tiktok.com/@user/video/7312345678901234567", platform: :tiktok)

    refute result[:success]
    assert_includes result[:error], "Invalid response"
  end

  test "only supports known platforms" do
    assert_equal %i[tiktok threads instagram], OembedService::PLATFORMS.keys
    refute OembedService::PLATFORMS.key?(:facebook)
    refute OembedService::PLATFORMS.key?(:youtube)
  end

  # === Caption extraction (class method, no HTTP) ===

  test "extract_caption_from_html strips all HTML tags" do
    html = '<blockquote class="instagram-media"><p>Check out this amazing sunset! #sunset #nature</p></blockquote>'
    caption = OembedService.extract_caption_from_html(html)

    assert_equal "Check out this amazing sunset! #sunset #nature", caption
    refute_includes caption, "<"
    refute_includes caption, ">"
  end

  test "extract_caption_from_html returns empty string for blank input" do
    assert_equal "", OembedService.extract_caption_from_html(nil)
    assert_equal "", OembedService.extract_caption_from_html("")
  end

  test "extract_caption_from_html handles script tags safely" do
    html = '<p>Normal text</p><script>alert("xss")</script>'
    caption = OembedService.extract_caption_from_html(html)

    refute_includes caption, "script"
    assert_includes caption, "Normal text"
  end

  private

  def stub_oembed_response(status, body)
    response = stub(status: status, body: body)
    Faraday::Connection.any_instance.stubs(:get).returns(response)
  end

  def stub_meta_credentials
    Rails.application.credentials.stubs(:dig).with(:meta, :app_id).returns("123456789")
    Rails.application.credentials.stubs(:dig).with(:meta, :client_token).returns("abc123token")
  end
end
