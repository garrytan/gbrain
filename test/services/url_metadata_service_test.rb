require "test_helper"

class UrlMetadataServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub global test_helper stub — we test the real service
    UrlMetadataService.unstub(:fetch)
  end

  test "fetch returns empty hash for empty input" do
    assert_equal({}, UrlMetadataService.fetch([]))
    assert_equal({}, UrlMetadataService.fetch(nil))
  end

  test "fetch deduplicates URLs" do
    Net::HTTP.any_instance.stubs(:request).returns(ok_response("<html><title>Test Page</title></html>"))

    result = UrlMetadataService.fetch(["https://example.com/a", "https://example.com/a"])
    assert_equal 1, result.size
  end

  test "fetch extracts title from HTML" do
    Net::HTTP.any_instance.stubs(:request).returns(ok_response("<html><head><title>SF Housing Reform</title></head></html>"))

    result = UrlMetadataService.fetch(["https://example.com/article"])
    assert_equal "SF Housing Reform", result["https://example.com/article"][:title]
    assert_equal "example.com", result["https://example.com/article"][:domain]
  end

  test "fetch prefers og:title over title tag" do
    html = '<html><head><meta property="og:title" content="OG Title Here"><title>Plain Title</title></head></html>'
    Net::HTTP.any_instance.stubs(:request).returns(ok_response(html))

    result = UrlMetadataService.fetch(["https://example.com/article"])
    assert_equal "OG Title Here", result["https://example.com/article"][:title]
  end

  test "fetch handles apostrophes in og:title" do
    html = '<html><head><meta property="og:title" content="SF\'s Housing Plan Under Lurie\'s Leadership"><title>Fallback</title></head></html>'
    Net::HTTP.any_instance.stubs(:request).returns(ok_response(html))

    result = UrlMetadataService.fetch(["https://example.com/article"])
    assert_equal "SF's Housing Plan Under Lurie's Leadership", result["https://example.com/article"][:title]
  end

  test "fetch falls back to domain on timeout" do
    Net::HTTP.any_instance.stubs(:request).raises(Net::OpenTimeout.new("timeout"))

    result = UrlMetadataService.fetch(["https://sfchronicle.com/article"])
    assert_equal "sfchronicle.com", result["https://sfchronicle.com/article"][:title]
    assert_equal "sfchronicle.com", result["https://sfchronicle.com/article"][:domain]
  end

  test "fetch falls back to domain on non-200 response" do
    Net::HTTP.any_instance.stubs(:request).returns(
      stub(body: '<html><title>Page Not Found | SF Chronicle</title></html>').tap { |r|
        r.stubs(:is_a?).with(Net::HTTPSuccess).returns(false)
      }
    )

    result = UrlMetadataService.fetch(["https://sfchronicle.com/deleted-article"])
    assert_equal "sfchronicle.com", result["https://sfchronicle.com/deleted-article"][:title]
  end

  test "fetch falls back to domain on connection error" do
    Net::HTTP.any_instance.stubs(:request).raises(Errno::ECONNREFUSED)

    result = UrlMetadataService.fetch(["https://example.com/article"])
    assert_equal "example.com", result["https://example.com/article"][:title]
  end

  test "fetch strips www from domain" do
    Net::HTTP.any_instance.stubs(:request).raises(Errno::ECONNREFUSED)

    result = UrlMetadataService.fetch(["https://www.nytimes.com/article"])
    assert_equal "nytimes.com", result["https://www.nytimes.com/article"][:domain]
  end

  test "fetch handles malformed URLs" do
    result = UrlMetadataService.fetch(["not-a-url"])
    assert_equal "not-a-url", result["not-a-url"][:title]
  end

  test "fetch handles multiple URLs" do
    Net::HTTP.any_instance.stubs(:request).returns(ok_response("<html><title>Page</title></html>"))

    urls = ["https://example1.com/a", "https://example2.com/b"]
    result = UrlMetadataService.fetch(urls)
    assert_equal 2, result.size
    assert result.key?("https://example1.com/a")
    assert result.key?("https://example2.com/b")
  end

  private

  def ok_response(body)
    stub(body: body).tap { |r| r.stubs(:is_a?).with(Net::HTTPSuccess).returns(true) }
  end
end
