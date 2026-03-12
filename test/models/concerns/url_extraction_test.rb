# frozen_string_literal: true

require "test_helper"

class UrlExtractionTest < ActiveSupport::TestCase
  # Use a simple test harness that includes the concern
  class TestExtractor
    include UrlExtraction
  end

  setup do
    @extractor = TestExtractor.new
  end

  test "returns empty array for nil text" do
    assert_equal [], @extractor.extract_urls_from_text(nil)
  end

  test "returns empty array for blank text" do
    assert_equal [], @extractor.extract_urls_from_text("")
    assert_equal [], @extractor.extract_urls_from_text("   ")
  end

  test "extracts single URL from text" do
    urls = @extractor.extract_urls_from_text("Check out https://example.com/article")
    assert_equal ["https://example.com/article"], urls
  end

  test "extracts multiple URLs from text" do
    text = "See https://x.com/garrytan/status/123 and also https://example.com/article"
    urls = @extractor.extract_urls_from_text(text)
    assert_equal 2, urls.length
    assert_includes urls, "https://x.com/garrytan/status/123"
    assert_includes urls, "https://example.com/article"
  end

  test "deduplicates URLs" do
    text = "Link: https://example.com and again https://example.com"
    urls = @extractor.extract_urls_from_text(text)
    assert_equal ["https://example.com"], urls
  end

  test "strips trailing period" do
    urls = @extractor.extract_urls_from_text("Visit https://example.com.")
    assert_equal ["https://example.com"], urls
  end

  test "strips trailing comma" do
    urls = @extractor.extract_urls_from_text("See https://example.com, and more")
    assert_equal ["https://example.com"], urls
  end

  test "strips trailing exclamation" do
    urls = @extractor.extract_urls_from_text("Wow https://example.com!")
    assert_equal ["https://example.com"], urls
  end

  test "strips trailing question mark" do
    urls = @extractor.extract_urls_from_text("Is it https://example.com?")
    assert_equal ["https://example.com"], urls
  end

  test "strips multiple trailing punctuation" do
    urls = @extractor.extract_urls_from_text("Really?! https://example.com?!")
    assert_equal ["https://example.com"], urls
  end

  test "preserves balanced parentheses in URLs like Wikipedia" do
    url = "https://en.wikipedia.org/wiki/Foo_(bar)"
    urls = @extractor.extract_urls_from_text("See #{url}")
    assert_equal [url], urls
  end

  test "strips unbalanced trailing parenthesis" do
    urls = @extractor.extract_urls_from_text("(see https://example.com/page)")
    assert_equal ["https://example.com/page"], urls
  end

  test "handles URLs with query parameters" do
    url = "https://example.com/page?foo=bar&baz=qux"
    urls = @extractor.extract_urls_from_text("Link: #{url}")
    assert_equal [url], urls
  end

  test "handles URLs with fragments" do
    url = "https://example.com/page#section"
    urls = @extractor.extract_urls_from_text("Link: #{url}")
    assert_equal [url], urls
  end

  test "does not capture URLs inside angle brackets" do
    urls = @extractor.extract_urls_from_text("See <https://example.com> for details")
    assert_equal ["https://example.com"], urls
  end

  test "does not capture URLs inside square brackets" do
    urls = @extractor.extract_urls_from_text("[https://example.com] is the link")
    assert_equal ["https://example.com"], urls
  end

  test "handles http and https" do
    text = "http://example.com and https://example.org"
    urls = @extractor.extract_urls_from_text(text)
    assert_equal 2, urls.length
    assert_includes urls, "http://example.com"
    assert_includes urls, "https://example.org"
  end
end
