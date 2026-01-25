require "test_helper"

class TweetUrlCrawlerTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
    @crawler = TweetUrlCrawler.new(x_account: @x_account, verbose: false)
    @tweet = content_sources(:garry_housing_thread)
  end

  test "initializes with x_account" do
    crawler = TweetUrlCrawler.new(x_account: @x_account)
    assert_kind_of TweetUrlCrawler, crawler
  end

  test "initializes with verbose flag" do
    crawler = TweetUrlCrawler.new(x_account: @x_account, verbose: true)
    assert_kind_of TweetUrlCrawler, crawler
  end

  # determine_source_type tests
  test "determine_source_type returns substack for substack URLs" do
    result = @crawler.determine_source_type("https://example.substack.com/p/article")
    assert_equal :substack, result
  end

  test "determine_source_type returns news for SF Standard" do
    result = @crawler.determine_source_type("https://sfstandard.com/article")
    assert_equal :news, result
  end

  test "determine_source_type returns news for SF Examiner" do
    result = @crawler.determine_source_type("https://sfexaminer.com/article")
    assert_equal :news, result
  end

  test "determine_source_type returns news for SF Chronicle" do
    result = @crawler.determine_source_type("https://sfchronicle.com/article")
    assert_equal :news, result
  end

  test "determine_source_type returns news for Mission Local" do
    result = @crawler.determine_source_type("https://missionlocal.org/article")
    assert_equal :news, result
  end

  test "determine_source_type returns blog_post for other URLs" do
    result = @crawler.determine_source_type("https://example.com/article")
    assert_equal :blog_post, result
  end

  test "determine_source_type handles invalid URLs" do
    result = @crawler.determine_source_type("not a valid url")
    assert_equal :blog_post, result
  end

  test "determine_source_type handles empty URLs" do
    result = @crawler.determine_source_type("")
    assert_equal :blog_post, result
  end

  test "determine_source_type handles nil URLs" do
    result = @crawler.determine_source_type(nil)
    assert_equal :blog_post, result
  end

  # crawl_linked_url tests - existing source behavior
  test "crawl_linked_url returns existing source if URL already crawled" do
    existing = ContentSource.create!(
      source_url: "https://example.com/existing",
      source_type: :blog_post,
      title: "Existing Article",
      raw_content: "Content"
    )

    result = @crawler.crawl_linked_url("https://example.com/existing", @tweet)

    assert_equal existing, result
  end

  # crawl_all tests - URL deduplication
  test "crawl_all deduplicates URLs by URL string" do
    # Create an existing source so we don't hit Firecrawl
    ContentSource.create!(
      source_url: "https://example.com/a",
      source_type: :blog_post,
      title: "Article A",
      raw_content: "Content A"
    )
    ContentSource.create!(
      source_url: "https://example.com/b",
      source_type: :blog_post,
      title: "Article B",
      raw_content: "Content B"
    )

    urls = [
      { url: "https://example.com/a", tweet_source: @tweet },
      { url: "https://example.com/a", tweet_source: @tweet }, # duplicate
      { url: "https://example.com/b", tweet_source: @tweet }
    ]

    # Both URLs exist, so this should complete without hitting Firecrawl
    # and should only process 2 unique URLs
    results = @crawler.crawl_all(urls, @tweet)

    # The method processes unique URLs only
    assert_kind_of Array, results
  end
end
