require "test_helper"

class XIngestionJobTest < ActiveSupport::TestCase
  setup do
    @garry = x_accounts(:garrytan)
    @growsf = x_accounts(:growsf)
    @inactive = x_accounts(:inactive_account)
  end

  # Tweet type detection
  test "determine_tweet_type returns original for no referenced tweets" do
    job = XIngestionJob.new
    tweet = { "referenced_tweets" => nil }
    assert_equal :original, job.send(:determine_tweet_type, tweet)

    tweet = { "referenced_tweets" => [] }
    assert_equal :original, job.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns retweet for retweeted reference" do
    job = XIngestionJob.new
    tweet = {
      "referenced_tweets" => [
        { "type" => "retweeted", "id" => "123" }
      ]
    }
    assert_equal :retweet, job.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns quote for quoted reference" do
    job = XIngestionJob.new
    tweet = {
      "referenced_tweets" => [
        { "type" => "quoted", "id" => "123" }
      ]
    }
    assert_equal :quote, job.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type returns reply for replied_to reference" do
    job = XIngestionJob.new
    tweet = {
      "referenced_tweets" => [
        { "type" => "replied_to", "id" => "123" }
      ]
    }
    assert_equal :reply, job.send(:determine_tweet_type, tweet)
  end

  test "determine_tweet_type prioritizes retweet over quote" do
    job = XIngestionJob.new
    tweet = {
      "referenced_tweets" => [
        { "type" => "quoted", "id" => "123" },
        { "type" => "retweeted", "id" => "456" }
      ]
    }
    assert_equal :retweet, job.send(:determine_tweet_type, tweet)
  end

  # Content building
  test "build_tweet_content returns text for original tweet" do
    job = XIngestionJob.new
    tweet = { "text" => "Hello world!" }
    content = job.send(:build_tweet_content, tweet, :original)
    assert_equal "Hello world!", content
  end

  test "build_tweet_content includes quoted content for quote tweets" do
    job = XIngestionJob.new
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
    content = job.send(:build_tweet_content, tweet, :quote)

    assert_includes content, "This is great!"
    assert_includes content, "[Quoting @quoteduser]"
    assert_includes content, "Original tweet content"
  end

  test "build_tweet_content includes reposted content for retweets" do
    job = XIngestionJob.new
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
    content = job.send(:build_tweet_content, tweet, :retweet)

    assert_includes content, "[Reposted from @originaluser]"
    assert_includes content, "Original tweet content"
  end

  test "build_tweet_content handles missing author gracefully" do
    job = XIngestionJob.new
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
    content = job.send(:build_tweet_content, tweet, :quote)

    assert_includes content, "[Quoting @unknown]"
  end

  # Source type determination
  test "determine_source_type returns substack for substack URLs" do
    job = XIngestionJob.new
    assert_equal :substack, job.send(:determine_source_type, "https://example.substack.com/p/article")
    assert_equal :substack, job.send(:determine_source_type, "https://SUBSTACK.COM/article")
  end

  test "determine_source_type returns news for known news sites" do
    job = XIngestionJob.new
    assert_equal :news, job.send(:determine_source_type, "https://sfstandard.com/article")
    assert_equal :news, job.send(:determine_source_type, "https://www.sfexaminer.com/news")
    assert_equal :news, job.send(:determine_source_type, "https://sfchronicle.com/local")
    assert_equal :news, job.send(:determine_source_type, "https://missionlocal.org/2024/01/article")
  end

  test "determine_source_type returns blog_post for unknown URLs" do
    job = XIngestionJob.new
    assert_equal :blog_post, job.send(:determine_source_type, "https://example.com/article")
    assert_equal :blog_post, job.send(:determine_source_type, "https://random-blog.com/post")
  end

  test "determine_source_type handles invalid URLs" do
    job = XIngestionJob.new
    assert_equal :blog_post, job.send(:determine_source_type, "not a url")
  end

  # Job behavior
  test "perform skips inactive accounts" do
    initial_count = ContentSource.count

    # This should return early without doing anything
    XIngestionJob.new.perform(@inactive.id)

    assert_equal initial_count, ContentSource.count
  end

  test "job is queued to default queue" do
    assert_equal "default", XIngestionJob.new.queue_name
  end
end
