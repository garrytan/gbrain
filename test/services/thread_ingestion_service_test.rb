# frozen_string_literal: true

require "test_helper"

class ThreadIngestionServiceTest < ActiveSupport::TestCase
  setup do
    @x_account = XAccount.find_or_create_by!(username: "testaccount") do |xa|
      xa.user_id = "12345"
    end
  end

  # Long tweet content handling
  test "build_tweet_content uses full text from note_tweet" do
    service = ThreadIngestionService.new(@x_account)

    tweet = {
      "id" => "123",
      "text" => "Truncated text that ends abruptly...",
      "note_tweet" => {
        "text" => "This is the full text of a long tweet that contains important context and a link https://t.co/abc123"
      },
      "author" => { "username" => "testuser" }
    }

    content = service.send(:build_tweet_content, tweet, :original)

    assert_equal tweet["note_tweet"]["text"], content
    assert_includes content, "important context"
    assert_includes content, "https://t.co/abc123"
  end

  test "build_tweet_content falls back to regular text for short tweets" do
    service = ThreadIngestionService.new(@x_account)

    tweet = {
      "id" => "123",
      "text" => "Short tweet under 280 chars",
      "author" => { "username" => "testuser" }
    }

    content = service.send(:build_tweet_content, tweet, :original)

    assert_equal "Short tweet under 280 chars", content
  end

  test "build_tweet_content uses full text for quoted tweets" do
    service = ThreadIngestionService.new(@x_account)

    tweet = {
      "id" => "123",
      "text" => "My comment on this...",
      "note_tweet" => nil,
      "referenced_tweets" => [
        {
          "type" => "quoted",
          "tweet" => {
            "id" => "456",
            "text" => "Quoted tweet truncated...",
            "note_tweet" => {
              "text" => "This is the full quoted tweet text with all the important details that would be cut off"
            },
            "author" => { "username" => "quoteduser" }
          }
        }
      ],
      "author" => { "username" => "testuser" }
    }

    content = service.send(:build_tweet_content, tweet, :quote)

    assert_includes content, "My comment on this..."
    assert_includes content, "[Quoting @quoteduser]"
    assert_includes content, "full quoted tweet text"
    assert_includes content, "important details"
  end

  test "collect_urls_from_tweet extracts URLs from note_tweet entities" do
    service = ThreadIngestionService.new(@x_account)

    source = ContentSource.create!(
      source_url: "https://x.com/test/status/999",
      source_type: :tweet,
      raw_content: "Test tweet"
    )

    tweet = {
      "id" => "123",
      "text" => "Check out this article...",
      "entities" => {},
      "note_tweet" => {
        "text" => "Check out this article https://t.co/abc123 for more info",
        "entities" => {
          "urls" => [
            {
              "url" => "https://t.co/abc123",
              "expanded_url" => "https://www.example.com/important-article"
            }
          ]
        }
      }
    }

    # Access the instance variable to check collected URLs
    service.instance_variable_set(:@urls_to_crawl, [])
    service.send(:collect_urls_from_tweet, tweet, source)

    urls_to_crawl = service.instance_variable_get(:@urls_to_crawl)
    assert_equal 1, urls_to_crawl.count
    assert_equal "https://www.example.com/important-article", urls_to_crawl.first[:url]
  end
end
