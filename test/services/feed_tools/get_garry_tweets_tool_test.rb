require "test_helper"

class FeedTools::GetGarryTweetsToolTest < ActiveSupport::TestCase
  setup do
    @tool = FeedTools::GetGarryTweetsTool.new(user: nil)
  end

  test "returns empty array when no garrytan account exists" do
    XAccount.where(username: "garrytan").destroy_all

    results = @tool.call({})

    assert_equal [], results
  end

  test "returns tweets from garrytan with bundles" do
    # Create a bundle for the garry_tweet fixture
    source = content_sources(:garry_tweet)
    ContentBundleBuilder.new(source).build

    results = @tool.call({ "since_days" => 7 })

    assert results.any?, "Expected some results"
    assert results.all? { |r| r[:author] == "garrytan" }
  end

  test "respects since_days parameter" do
    # Set the tweet to 45 days ago
    source = content_sources(:garry_tweet)
    source.update!(published_at: 45.days.ago)
    ContentBundleBuilder.new(source).build

    # Looking back only 7 days should not find it (tweet is 45 days old)
    results = @tool.call({ "since_days" => 7 })
    assert_equal [], results

    # Looking back 60 days should find it
    results = @tool.call({ "since_days" => 60 })
    assert results.any?
  end

  test "respects limit parameter" do
    source = content_sources(:garry_tweet)
    ContentBundleBuilder.new(source).build

    results = @tool.call({ "limit" => 1 })

    assert_equal 1, results.length
  end

  test "returns bundle metadata" do
    source = content_sources(:garry_tweet)
    ContentBundleBuilder.new(source).build

    results = @tool.call({})

    result = results.first
    assert result[:bundle_id].present?
    assert result[:source_type].present?
    assert result[:url].present?
  end
end
