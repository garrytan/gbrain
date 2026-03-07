require "test_helper"

class ShortLinkTest < ActiveSupport::TestCase
  test "for_url creates a new short link" do
    url = "https://garryslist.org/posts/test-article?utm_source=digest&utm_medium=email"
    short_link = ShortLink.for_url(url)

    assert short_link.persisted?
    assert_equal url, short_link.original_url
    assert_equal "email", short_link.source
    assert_match(/\A[a-z0-9]{8}\z/, short_link.code)
  end

  test "for_url deduplicates by original_url" do
    url = "https://garryslist.org/posts/dedup-test?utm_source=digest&utm_medium=email"
    first = ShortLink.for_url(url)
    second = ShortLink.for_url(url)

    assert_equal first.id, second.id
    assert_equal first.code, second.code
  end

  test "for_url with different source" do
    sl = ShortLink.for_url("https://garryslist.org/posts/x-test", source: "x_post")
    assert_equal "x_post", sl.source
  end

  test "validates original_url must be garryslist domain" do
    sl = ShortLink.new(code: "abcd1234", original_url: "https://evil.com/phishing")
    assert_not sl.valid?
    assert sl.errors[:original_url].any?
  end

  test "validates code format" do
    sl = ShortLink.new(code: "ABC", original_url: "https://garryslist.org/test")
    assert_not sl.valid?
    assert sl.errors[:code].any?
  end

  test "short_url returns gli.st URL" do
    sl = short_links(:post_link)
    assert_equal "https://short.test/abc12345", sl.short_url
  end

  test "short_url_with_attribution appends signed token" do
    sl = short_links(:post_link)
    url = sl.short_url_with_attribution(user_id: 1, user_email_id: 2)

    assert url.start_with?("https://short.test/abc12345?c=")
    token = url.split("?c=").last
    decoded = ClickAttribution.decode(token)
    assert_equal 1, decoded[:user_id]
    assert_equal 2, decoded[:user_email_id]
  end

  test "generate_code produces unique 8-char codes" do
    codes = 10.times.map { ShortLink.generate_code(length: 8) }
    assert codes.all? { |c| c.match?(/\A[a-z0-9]{8}\z/) }
    assert_equal 10, codes.uniq.length
  end

  test "click_count is incremented by counter_cache" do
    sl = short_links(:post_link)
    assert_equal 0, sl.click_count

    LinkClick.create!(short_link: sl, ip_address: "1.2.3.4")
    sl.reload
    assert_equal 1, sl.click_count
  end
end
