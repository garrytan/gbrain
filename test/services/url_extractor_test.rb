require "test_helper"

class UrlExtractorTest < ActiveSupport::TestCase
  test "extracts markdown links from body" do
    body = "Check [this article](https://example.com/article) and [another](https://news.com/story)."

    urls = UrlExtractor.extract(body)

    assert_includes urls, "https://example.com/article"
    assert_includes urls, "https://news.com/story"
    assert_equal 2, urls.size
  end

  test "extracts URLs from related_links hash array" do
    urls = UrlExtractor.extract("No links here.", [
      { "url" => "https://a.com" },
      { "url" => "https://b.com" }
    ])

    assert_includes urls, "https://a.com"
    assert_includes urls, "https://b.com"
  end

  test "extracts URLs from related_links with symbol keys" do
    urls = UrlExtractor.extract("", [{ url: "https://sym.com" }])

    assert_includes urls, "https://sym.com"
  end

  test "extracts URLs from related_links string array" do
    urls = UrlExtractor.extract("", ["https://str.com"])

    assert_includes urls, "https://str.com"
  end

  test "deduplicates URLs" do
    body = "See [link](https://same.com) and [link2](https://same.com)."

    urls = UrlExtractor.extract(body)

    assert_equal 1, urls.size
    assert_includes urls, "https://same.com"
  end

  test "combines body and related_links URLs" do
    body = "Read [here](https://body.com)."
    related = [{ "url" => "https://related.com" }]

    urls = UrlExtractor.extract(body, related)

    assert_equal 2, urls.size
    assert_includes urls, "https://body.com"
    assert_includes urls, "https://related.com"
  end

  test "handles nil body" do
    urls = UrlExtractor.extract(nil, [{ "url" => "https://a.com" }])

    assert_equal 1, urls.size
  end

  test "handles nil related_links" do
    urls = UrlExtractor.extract("No links.", nil)

    assert_equal 0, urls.size
  end

  test "handles empty inputs" do
    urls = UrlExtractor.extract("", [])

    assert_equal 0, urls.size
  end

  test "skips blank URLs in related_links" do
    urls = UrlExtractor.extract("", [{ "url" => "" }, { "url" => nil }])

    assert_equal 0, urls.size
  end

  # ─────────────────────────────────────────────────────────
  # TWEET_EMBED_PATTERN
  # ─────────────────────────────────────────────────────────

  test "TWEET_EMBED_PATTERN matches x.com embed" do
    text = "{{tweet:https://x.com/user/status/123456}}"
    matches = text.scan(UrlExtractor::TWEET_EMBED_PATTERN)

    assert_equal 1, matches.size
    assert_equal "https://x.com/user/status/123456", matches[0][0]
    assert_equal "123456", matches[0][1]
  end

  test "TWEET_EMBED_PATTERN matches twitter.com embed with compact flag" do
    text = "{{tweet:https://twitter.com/sfmayor/status/789012|compact}}"
    matches = text.scan(UrlExtractor::TWEET_EMBED_PATTERN)

    assert_equal 1, matches.size
    assert_equal "https://twitter.com/sfmayor/status/789012", matches[0][0]
    assert_equal "789012", matches[0][1]
  end

  test "TWEET_EMBED_PATTERN does not match bare URLs" do
    text = "https://x.com/user/status/123456"
    matches = text.scan(UrlExtractor::TWEET_EMBED_PATTERN)

    assert_equal 0, matches.size
  end
end
