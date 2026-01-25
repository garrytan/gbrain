require "test_helper"

class TweetLinkCreatorTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
    @creator = TweetLinkCreator.new(x_account: @x_account)
    @tweet = content_sources(:garry_housing_thread)
  end

  test "initializes with x_account" do
    creator = TweetLinkCreator.new(x_account: @x_account)
    assert_kind_of TweetLinkCreator, creator
  end

  # collect_urls tests
  test "collect_urls returns array of url hashes" do
    mock_api = Object.new
    mock_api.define_singleton_method(:extract_all_urls) do |tweet|
      ["https://example.com/1", "https://example.com/2"]
    end

    tweet_data = { "text" => "Check this out" }
    result = @creator.collect_urls(tweet_data, @tweet, mock_api)

    assert_kind_of Array, result
    assert_equal 2, result.length
    assert_equal "https://example.com/1", result[0][:url]
    assert_equal @tweet, result[0][:tweet_source]
  end

  test "collect_urls returns empty array when no URLs" do
    mock_api = Object.new
    mock_api.define_singleton_method(:extract_all_urls) do |tweet|
      []
    end

    result = @creator.collect_urls({}, @tweet, mock_api)

    assert_equal [], result
  end

  test "collect_urls preserves all URLs from API" do
    mock_api = Object.new
    mock_api.define_singleton_method(:extract_all_urls) do |tweet|
      ["https://a.com", "https://b.com", "https://c.com"]
    end

    result = @creator.collect_urls({}, @tweet, mock_api)

    assert_equal 3, result.length
    urls = result.map { |r| r[:url] }
    assert_includes urls, "https://a.com"
    assert_includes urls, "https://b.com"
    assert_includes urls, "https://c.com"
  end

  test "collect_urls associates all URLs with the same tweet source" do
    mock_api = Object.new
    mock_api.define_singleton_method(:extract_all_urls) do |tweet|
      ["https://a.com", "https://b.com"]
    end

    result = @creator.collect_urls({}, @tweet, mock_api)

    result.each do |url_hash|
      assert_equal @tweet, url_hash[:tweet_source]
    end
  end

  # Note: create() tests that require AffinityScoreAgent are integration tests
  # and should run with PROMPT_EVAL=1 or similar flag to make real API calls
end
