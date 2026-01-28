require "test_helper"

class XIngestionJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @garry = x_accounts(:garrytan)
    @growsf = x_accounts(:growsf)
    @inactive = x_accounts(:inactive_account)
  end

  # Job behavior
  test "perform skips inactive accounts" do
    initial_count = ContentSource.count

    # This should return early without doing anything
    XIngestionJob.new.perform(@inactive.id)

    assert_equal initial_count, ContentSource.count
  end

  test "job is queued to low queue" do
    assert_equal "low", XIngestionJob.new.queue_name
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Concurrent mode (v0.10.0)
  # ═══════════════════════════════════════════════════════════════════════════

  test "fan_out_concurrent groups tweets by conversation_id" do
    job = XIngestionJob.new

    # Create XPosts with different conversation_ids
    xp1 = XPost.create!(tweet_id: "fanout_001", author_username: "garrytan", text: "T1",
      tweeted_at: 1.hour.ago, conversation_id: "conv_A", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "fanout_001", "text" => "T1" })
    xp2 = XPost.create!(tweet_id: "fanout_002", author_username: "garrytan", text: "T2",
      tweeted_at: 1.hour.ago, conversation_id: "conv_A", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "fanout_002", "text" => "T2" })
    xp3 = XPost.create!(tweet_id: "fanout_003", author_username: "garrytan", text: "T3",
      tweeted_at: 1.hour.ago, conversation_id: "conv_B", garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "fanout_003", "text" => "T3" })

    ingestion_tweets = XPost.where(tweet_id: %w[fanout_001 fanout_002 fanout_003]).should_ingest

    # Should enqueue TweetIngestionJob: 2 jobs (conv_A with 2 tweets, conv_B with 1)
    assert_enqueued_jobs 2, only: TweetIngestionJob do
      job.send(:fan_out_concurrent, @garry, ingestion_tweets)
    end
  end

  test "fan_out_concurrent handles orphan tweets without conversation_id" do
    job = XIngestionJob.new

    xp = XPost.create!(tweet_id: "orphan_001", author_username: "garrytan", text: "Orphan",
      tweeted_at: 1.hour.ago, conversation_id: nil, garrylist_worthy: true, classified_at: Time.current,
      raw_api_response: { "id" => "orphan_001", "text" => "Orphan" })

    ingestion_tweets = XPost.where(tweet_id: "orphan_001").should_ingest

    assert_enqueued_jobs 1, only: TweetIngestionJob do
      job.send(:fan_out_concurrent, @garry, ingestion_tweets)
    end
  end

  test "fan_out_concurrent updates last_tweet_id to newest tweet" do
    job = XIngestionJob.new
    @garry.update!(last_tweet_id: nil)

    xp1 = XPost.create!(tweet_id: "newest_001", author_username: "garrytan", text: "Old",
      tweeted_at: 2.hours.ago, conversation_id: "conv_C", garrylist_worthy: true, classified_at: Time.current,
      created_at: 2.hours.ago,
      raw_api_response: { "id" => "newest_001", "text" => "Old" })
    xp2 = XPost.create!(tweet_id: "newest_002", author_username: "garrytan", text: "New",
      tweeted_at: 1.hour.ago, conversation_id: "conv_C", garrylist_worthy: true, classified_at: Time.current,
      created_at: 1.hour.ago,
      raw_api_response: { "id" => "newest_002", "text" => "New" })

    ingestion_tweets = XPost.where(tweet_id: %w[newest_001 newest_002]).should_ingest

    job.send(:fan_out_concurrent, @garry, ingestion_tweets)

    @garry.reload
    assert_equal "newest_002", @garry.last_tweet_id
  end
end

# Tests for ThreadIngestionService methods that were previously in XIngestionJob
class ThreadIngestionServiceMethodsTest < ActiveSupport::TestCase
  setup do
    @garry = x_accounts(:garrytan)
    @service = ThreadIngestionService.new(@garry)
  end

  # Tweet type detection
  test "determine_tweet_type returns original for no referenced tweets" do
    tweet = { "referenced_tweets" => nil }
    assert_equal :original, @service.send(:determine_tweet_type, tweet)

    tweet = { "referenced_tweets" => [] }
    assert_equal :original, @service.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns retweet for retweeted reference" do
    tweet = {
      "referenced_tweets" => [
        { "type" => "retweeted", "id" => "123" }
      ]
    }
    assert_equal :retweet, @service.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns quote for quoted reference" do
    tweet = {
      "referenced_tweets" => [
        { "type" => "quoted", "id" => "123" }
      ]
    }
    assert_equal :quote, @service.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns reply for replied_to reference" do
    tweet = {
      "referenced_tweets" => [
        { "type" => "replied_to", "id" => "123" }
      ]
    }
    assert_equal :reply, @service.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type prioritizes retweet over quote" do
    tweet = {
      "referenced_tweets" => [
        { "type" => "quoted", "id" => "123" },
        { "type" => "retweeted", "id" => "456" }
      ]
    }
    assert_equal :retweet, @service.send(:determine_tweet_type, tweet)
  end

  # Content building
  test "build_tweet_content returns text for original tweet" do
    tweet = { "text" => "Hello world!" }
    content = @service.send(:build_tweet_content, tweet, :original)
    assert_equal "Hello world!", content
  end

  test "build_tweet_content includes quoted content for quote tweets" do
    tweet = {
      "text" => "This is great!",
      "referenced_tweets" => [
        {
          "type" => "quoted",
          "tweet" => {
            "text" => "Original tweet content",
            "author" => { "username" => "quoteduser" }
          }
        }
      ]
    }
    content = @service.send(:build_tweet_content, tweet, :quote)

    assert_includes content, "This is great!"
    assert_includes content, "[Quoting @quoteduser]"
    assert_includes content, "Original tweet content"
  end

  test "build_tweet_content includes reposted content for retweets" do
    tweet = {
      "text" => "RT: ",
      "referenced_tweets" => [
        {
          "type" => "retweeted",
          "tweet" => {
            "text" => "Original tweet content",
            "author" => { "username" => "originaluser" }
          }
        }
      ]
    }
    content = @service.send(:build_tweet_content, tweet, :retweet)

    assert_includes content, "[Reposted from @originaluser]"
    assert_includes content, "Original tweet content"
  end

  test "build_tweet_content handles missing author gracefully" do
    tweet = {
      "text" => "Quote tweet",
      "referenced_tweets" => [
        {
          "type" => "quoted",
          "tweet" => {
            "text" => "Original content"
            # No author
          }
        }
      ]
    }
    content = @service.send(:build_tweet_content, tweet, :quote)

    assert_includes content, "[Quoting @unknown]"
  end

  # Source type determination
  test "determine_source_type returns substack for substack URLs" do
    assert_equal :substack, @service.send(:determine_source_type, "https://example.substack.com/p/article")
    assert_equal :substack, @service.send(:determine_source_type, "https://SUBSTACK.COM/article")
  end

  test "determine_source_type returns news for known news sites" do
    assert_equal :news, @service.send(:determine_source_type, "https://sfstandard.com/article")
    assert_equal :news, @service.send(:determine_source_type, "https://www.sfexaminer.com/news")
    assert_equal :news, @service.send(:determine_source_type, "https://sfchronicle.com/local")
    assert_equal :news, @service.send(:determine_source_type, "https://missionlocal.org/2024/01/article")
  end

  test "determine_source_type returns blog_post for unknown URLs" do
    assert_equal :blog_post, @service.send(:determine_source_type, "https://example.com/article")
    assert_equal :blog_post, @service.send(:determine_source_type, "https://random-blog.com/post")
  end

  test "determine_source_type handles invalid URLs" do
    assert_equal :blog_post, @service.send(:determine_source_type, "not a url")
  end
end
