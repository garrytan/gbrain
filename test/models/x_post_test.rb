require "test_helper"

class XPostTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
  end

  # ─────────────────────────────────────────────────────────
  # XPost.retrieve - Tweet caching
  # ─────────────────────────────────────────────────────────

  test "retrieve returns cached XPost if exists" do
    # Create an existing XPost
    existing = XPost.create!(
      tweet_id: "123456789",
      author_username: "testuser",
      author_id: "111",
      text: "Test tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: { "id" => "123456789", "text" => "Test tweet" }
    )

    # Retrieve should return the cached version without API call
    result = XPost.retrieve("123456789")

    assert_equal existing.id, result.id
    assert_equal "testuser", result.author_username
  end

  test "retrieve with x_account promotes discovered tweet to eligible" do
    # Create a discovered XPost (no x_account)
    discovered = XPost.create!(
      tweet_id: "123456789",
      author_username: "testuser",
      author_id: "111",
      text: "Test tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: { "id" => "123456789" },
      x_account: nil
    )

    assert_nil discovered.x_account_id

    # Retrieve with x_account should update it
    result = XPost.retrieve("123456789", x_account: @x_account)

    assert_equal @x_account.id, result.x_account_id
  end

  test "retrieve_from_data caches tweet data" do
    tweet_data = {
      "id" => "987654321",
      "text" => "Hello world",
      "author" => { "username" => "someone" },
      "author_id" => "222",
      "created_at" => Time.current.iso8601,
      "conversation_id" => "987654321"
    }

    assert_difference "XPost.count", 1 do
      result = XPost.retrieve_from_data(tweet_data)
      assert_equal "987654321", result.tweet_id
      assert_equal "someone", result.author_username
      assert_equal "Hello world", result.text
    end
  end

  test "retrieve_from_data returns existing if already cached" do
    tweet_data = {
      "id" => "111222333",
      "text" => "Already exists",
      "author" => { "username" => "existinguser" },
      "author_id" => "333",
      "created_at" => Time.current.iso8601
    }

    # First call creates it
    first = XPost.retrieve_from_data(tweet_data)

    # Second call returns cached
    assert_no_difference "XPost.count" do
      second = XPost.retrieve_from_data(tweet_data)
      assert_equal first.id, second.id
    end
  end

  test "retrieve handles race condition gracefully" do
    tweet_data = {
      "id" => "race123",
      "text" => "Race condition test",
      "author" => { "username" => "racer" },
      "author_id" => "444",
      "created_at" => Time.current.iso8601
    }

    # Simulate race: create directly then try retrieve_from_data
    XPost.create!(
      tweet_id: "race123",
      author_username: "racer",
      author_id: "444",
      text: "Race condition test",
      tweeted_at: Time.current,
      raw_api_response: tweet_data
    )

    # Should not raise, should return existing
    result = XPost.retrieve_from_data(tweet_data)
    assert_equal "race123", result.tweet_id
  end

  test "retrieve handles RecordInvalid uniqueness error from validation" do
    tweet_data = {
      "id" => "validation_race",
      "text" => "Validation race test",
      "author" => { "username" => "validator" },
      "author_id" => "555",
      "created_at" => Time.current.iso8601
    }

    # Pre-create the record
    existing = XPost.create!(
      tweet_id: "validation_race",
      author_username: "validator",
      author_id: "555",
      text: "Validation race test",
      tweeted_at: Time.current,
      raw_api_response: tweet_data
    )

    # Make find_by return nil first time (simulating race), then return existing
    call_count = 0
    XPost.stubs(:find_by).with { |args| args[:tweet_id] == "validation_race" }.returns(nil).then.returns(existing)

    # This would normally raise RecordInvalid due to uniqueness validation
    # but our rescue should catch it and return the existing record
    result = XPost.retrieve("validation_race", tweet_data: tweet_data)
    assert_equal existing.id, result.id
  end

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  test "discovered scope returns tweets without x_account" do
    XPost.create!(
      tweet_id: "discovered1",
      author_username: "other",
      author_id: "555",
      text: "Discovered tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: nil
    )

    XPost.create!(
      tweet_id: "eligible1",
      author_username: "garrytan",
      author_id: "666",
      text: "Eligible tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account
    )

    discovered = XPost.discovered
    assert discovered.any? { |x| x.tweet_id == "discovered1" }
    assert_not discovered.any? { |x| x.tweet_id == "eligible1" }
  end

  # ─────────────────────────────────────────────────────────
  # 3-State Classification Scopes
  # ─────────────────────────────────────────────────────────

  test "worthy scope returns only garrylist_worthy: true" do
    worthy = XPost.create!(
      tweet_id: "worthy1",
      author_username: "garrytan",
      author_id: "111",
      text: "Political tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: true,
      classified_at: Time.current
    )

    not_worthy = XPost.create!(
      tweet_id: "not_worthy1",
      author_username: "garrytan",
      author_id: "111",
      text: "Not political",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: false,
      classified_at: Time.current
    )

    unclear = XPost.create!(
      tweet_id: "unclear1",
      author_username: "garrytan",
      author_id: "111",
      text: "Borderline tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: nil,
      classified_at: Time.current
    )

    result = XPost.worthy
    assert result.include?(worthy)
    assert_not result.include?(not_worthy)
    assert_not result.include?(unclear)
  end

  test "unclear scope returns classified tweets with nil worthy" do
    worthy = XPost.create!(
      tweet_id: "worthy2",
      author_username: "garrytan",
      author_id: "111",
      text: "Political",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: true,
      classified_at: Time.current
    )

    unclear = XPost.create!(
      tweet_id: "unclear2",
      author_username: "garrytan",
      author_id: "111",
      text: "Borderline",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: nil,
      classified_at: Time.current
    )

    unclassified = XPost.create!(
      tweet_id: "unclassified1",
      author_username: "garrytan",
      author_id: "111",
      text: "Not yet classified",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: nil,
      classified_at: nil
    )

    result = XPost.unclear
    assert result.include?(unclear)
    assert_not result.include?(worthy)
    assert_not result.include?(unclassified), "Unclassified should not be in unclear scope"
  end

  test "should_ingest scope returns worthy and unclear, excludes not_worthy" do
    worthy = XPost.create!(
      tweet_id: "should_ingest_worthy",
      author_username: "garrytan",
      author_id: "111",
      text: "Political tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: true,
      classified_at: Time.current
    )

    unclear = XPost.create!(
      tweet_id: "should_ingest_unclear",
      author_username: "garrytan",
      author_id: "111",
      text: "Borderline tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: nil,
      classified_at: Time.current
    )

    not_worthy = XPost.create!(
      tweet_id: "should_not_ingest",
      author_username: "garrytan",
      author_id: "111",
      text: "Not political",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: false,
      classified_at: Time.current
    )

    result = XPost.should_ingest
    assert result.include?(worthy), "Worthy should be in should_ingest"
    assert result.include?(unclear), "Unclear should be in should_ingest"
    assert_not result.include?(not_worthy), "Not worthy should NOT be in should_ingest"
  end

  test "not_worthy scope returns only garrylist_worthy: false" do
    not_worthy = XPost.create!(
      tweet_id: "not_worthy_test",
      author_username: "garrytan",
      author_id: "111",
      text: "Coffee tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: false,
      classified_at: Time.current
    )

    worthy = XPost.create!(
      tweet_id: "worthy_test",
      author_username: "garrytan",
      author_id: "111",
      text: "Political tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: @x_account,
      garrylist_worthy: true,
      classified_at: Time.current
    )

    result = XPost.not_worthy
    assert result.include?(not_worthy)
    assert_not result.include?(worthy)
  end

  # ─────────────────────────────────────────────────────────
  # Media Expansion Detection (for quoted tweets)
  # ─────────────────────────────────────────────────────────

  test "media_incomplete? returns true when has media_keys but no _media_includes" do
    # Expansion data from quoted tweet (has media_keys but no _media_includes)
    incomplete_data = {
      "id" => "123",
      "text" => "Has media",
      "attachments" => {
        "media_keys" => ["3_123456789"]
      }
    }

    assert XPost.send(:media_incomplete?, incomplete_data),
      "Should detect incomplete media data"
  end

  test "media_incomplete? returns false when has _media_includes" do
    complete_data = {
      "id" => "123",
      "text" => "Has media",
      "attachments" => {
        "media_keys" => ["3_123456789"]
      },
      "_media_includes" => [
        { "media_key" => "3_123456789", "type" => "photo" }
      ]
    }

    assert_not XPost.send(:media_incomplete?, complete_data),
      "Should not flag complete media data"
  end

  test "media_incomplete? returns false when no media_keys" do
    no_media_data = {
      "id" => "123",
      "text" => "No media"
    }

    assert_not XPost.send(:media_incomplete?, no_media_data),
      "Should not flag data without media"
  end

  test "media_missing_from_cache? returns true when cache lacks media that tweet has" do
    cached = XPost.create!(
      tweet_id: "cache_test_1",
      author_username: "test",
      author_id: "111",
      text: "Test",
      tweeted_at: 1.day.ago,
      raw_api_response: { "id" => "cache_test_1" }  # No _media_includes
    )

    new_data = {
      "attachments" => { "media_keys" => ["3_abc"] }
    }

    assert XPost.send(:media_missing_from_cache?, cached, new_data),
      "Should detect missing media in cache"
  end

  test "media_missing_from_cache? returns false when cache has media" do
    cached = XPost.create!(
      tweet_id: "cache_test_2",
      author_username: "test",
      author_id: "222",
      text: "Test",
      tweeted_at: 1.day.ago,
      raw_api_response: {
        "id" => "cache_test_2",
        "_media_includes" => [{ "media_key" => "3_xyz" }]
      }
    )

    new_data = {
      "attachments" => { "media_keys" => ["3_xyz"] }
    }

    assert_not XPost.send(:media_missing_from_cache?, cached, new_data),
      "Should not flag cache that has media"
  end

  # ─────────────────────────────────────────────────────────
  # Worthiness Propagation
  # ─────────────────────────────────────────────────────────

  test "propagates garrylist_worthy true to content_source" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      garrylist_worthy: nil
    )
    x_post = XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: source,
      author_username: "testuser",
      text: "Test tweet",
      tweeted_at: Time.current,
      garrylist_worthy: nil
    )

    x_post.update!(garrylist_worthy: true)

    assert source.reload.garrylist_worthy?, "ContentSource should be marked worthy"
  end

  test "propagates garrylist_worthy false to content_source" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      garrylist_worthy: true
    )
    x_post = XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: source,
      author_username: "testuser",
      text: "Test tweet",
      tweeted_at: Time.current,
      garrylist_worthy: true
    )

    x_post.update!(garrylist_worthy: false)

    assert_not source.reload.garrylist_worthy?, "ContentSource should be marked not worthy"
  end

  test "does not propagate when content_source is nil" do
    x_post = XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: nil,
      author_username: "testuser",
      text: "Test tweet",
      tweeted_at: Time.current,
      garrylist_worthy: nil
    )

    assert_nothing_raised do
      x_post.update!(garrylist_worthy: true)
    end
  end

  test "does not propagate when garrylist_worthy unchanged" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      garrylist_worthy: true
    )
    x_post = XPost.create!(
      tweet_id: SecureRandom.hex(8),
      content_source: source,
      author_username: "testuser",
      text: "Test tweet",
      tweeted_at: Time.current,
      garrylist_worthy: true
    )

    # Update something other than garrylist_worthy
    original_updated_at = source.updated_at
    sleep 0.01
    x_post.update!(text: "Updated text")

    # ContentSource shouldn't have been updated (propagation shouldn't fire)
    # Note: we can't easily test that update! wasn't called, but we can verify
    # the garrylist_worthy value is still the same
    assert source.reload.garrylist_worthy?, "ContentSource should still be worthy"
  end

  # ─────────────────────────────────────────────────────────
  # X Article URL extraction
  # ─────────────────────────────────────────────────────────

  test "extracted_urls skips article inline URLs" do
    # Article entities contain inline links within the article body.
    # These should NOT be crawled — the text is already captured by full_text().
    x_post = XPost.create!(
      tweet_id: "article_test_1",
      author_username: "eriktorenberg",
      author_id: "123",
      text: "https://t.co/WFYEEDaq4P",
      tweeted_at: 1.day.ago,
      raw_api_response: {
        "id" => "article_test_1",
        "text" => "https://t.co/WFYEEDaq4P",
        "article" => {
          "plain_text" => "Full article body...",
          "title" => "The Case for Scaling Venture",
          "entities" => {
            "urls" => [
              { "text" => "https://www.a16z.news/p/firm-fund" },
              { "text" => "https://www.youtube.com/shorts/opFl1RXZUSE" }
            ]
          }
        }
      }
    )

    urls = x_post.extracted_urls
    assert_empty urls, "Should not extract article inline URLs"
  end

  test "extracted_urls filters x.com article URLs" do
    x_post = XPost.create!(
      tweet_id: "article_test_2",
      author_username: "testuser",
      author_id: "123",
      text: "Check this out",
      tweeted_at: 1.day.ago,
      raw_api_response: {
        "id" => "article_test_2",
        "text" => "Check this out",
        "entities" => {
          "urls" => [
            { "expanded_url" => "https://x.com/user/status/123" },
            { "expanded_url" => "https://x.com/i/article/2021251488534933504" },
            { "expanded_url" => "https://example.com/real-article" }
          ]
        }
      }
    )

    urls = x_post.extracted_urls
    # X article URLs are Twitter URLs — content already in API response
    assert_not_includes urls, "https://x.com/i/article/2021251488534933504"
    assert_includes urls, "https://example.com/real-article"
    assert_not_includes urls, "https://x.com/user/status/123"
  end

  test "extracted_urls falls back to regular entities when no article" do
    x_post = XPost.create!(
      tweet_id: "article_test_3",
      author_username: "testuser",
      author_id: "123",
      text: "Regular tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {
        "id" => "article_test_3",
        "text" => "Regular tweet https://t.co/abc",
        "entities" => {
          "urls" => [
            { "expanded_url" => "https://example.com/article" }
          ]
        }
      }
    )

    urls = x_post.extracted_urls
    assert_equal ["https://example.com/article"], urls
  end

  # ─────────────────────────────────────────────────────────
  # XPost.extract_tweet_id
  # ─────────────────────────────────────────────────────────

  test "extract_tweet_id parses x.com status URL" do
    assert_equal "1234567890", XPost.extract_tweet_id("https://x.com/garrytan/status/1234567890")
  end

  test "extract_tweet_id parses twitter.com status URL" do
    assert_equal "9876543210", XPost.extract_tweet_id("https://twitter.com/elonmusk/status/9876543210")
  end

  test "extract_tweet_id returns nil for non-status URLs" do
    assert_nil XPost.extract_tweet_id("https://x.com/garrytan")
    assert_nil XPost.extract_tweet_id("https://example.com/article")
    assert_nil XPost.extract_tweet_id("https://x.com/garrytan/likes")
  end

  test "extract_tweet_id returns nil for nil input" do
    assert_nil XPost.extract_tweet_id(nil)
    assert_nil XPost.extract_tweet_id("")
  end

  # ─────────────────────────────────────────────────────────
  # Multi-user eligible scope regression
  # ─────────────────────────────────────────────────────────

  test "eligible scope includes x_posts from x_accounts with a writer" do
    garry = users(:garry_tan)
    garry_account = x_accounts(:garrytan)
    assert_equal garry.id, garry_account.writer_id, "Fixture: garrytan x_account should have writer_id set"

    eligible_post = XPost.create!(
      tweet_id: "eligible_writer_test",
      author_username: "garrytan",
      author_id: "111",
      text: "Writer's tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: garry_account,
      in_reply_to_id: nil
    )

    assert XPost.eligible.include?(eligible_post), "Tweet from x_account with writer should be eligible"
  end

  test "eligible scope excludes x_posts from x_accounts without a writer" do
    non_writer_account = x_accounts(:growsf)
    assert_nil non_writer_account.writer_id, "Fixture: growsf x_account should have no writer"

    ineligible_post = XPost.create!(
      tweet_id: "ineligible_no_writer",
      author_username: "growsf",
      author_id: "222",
      text: "Org tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: non_writer_account
    )

    assert_not XPost.eligible.include?(ineligible_post), "Tweet from x_account without writer should not be eligible"
  end

  test "eligible scope includes x_posts from can_become_root_content_source accounts without writer" do
    contributor = XAccount.create!(username: "contributor_eligible_test", active: true, can_become_root_content_source: true)
    assert_nil contributor.writer_id

    contributor_post = XPost.create!(
      tweet_id: "eligible_contributor_test",
      author_username: "contributor_eligible_test",
      author_id: "333",
      text: "Contributor tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: contributor,
      in_reply_to_id: nil
    )

    assert XPost.eligible.include?(contributor_post), "Tweet from can_become_root_content_source account should be eligible"
    assert contributor_post.eligible?, "Instance method should agree"
  end

  test "eligible scope excludes accounts with neither writer nor can_become_root_content_source" do
    plain_account = XAccount.create!(username: "plain_eligible_test", active: true, can_become_root_content_source: false)
    assert_nil plain_account.writer_id

    plain_post = XPost.create!(
      tweet_id: "ineligible_plain_test",
      author_username: "plain_eligible_test",
      author_id: "444",
      text: "Plain account tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: plain_account
    )

    assert_not XPost.eligible.include?(plain_post), "Tweet from account with neither writer nor flag should not be eligible"
    assert_not plain_post.eligible?, "Instance method should agree"
  end

  test "eligible scope excludes replies even from writer accounts" do
    garry_account = x_accounts(:garrytan)

    # Create parent tweet first (in_reply_to_id is a FK)
    parent = XPost.create!(
      tweet_id: "parent_for_reply_test",
      author_username: "someone",
      author_id: "999",
      text: "Parent tweet",
      tweeted_at: 2.days.ago,
      raw_api_response: {}
    )

    reply_post = XPost.create!(
      tweet_id: "reply_from_writer",
      author_username: "garrytan",
      author_id: "111",
      text: "This is a reply",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: garry_account,
      in_reply_to: parent
    )

    assert_not XPost.eligible.include?(reply_post), "Replies should not be eligible even from writer accounts"
  end

  test "eligible? instance method matches eligible scope" do
    garry_account = x_accounts(:garrytan)

    eligible_post = XPost.create!(
      tweet_id: "eligible_instance_test",
      author_username: "garrytan",
      author_id: "111",
      text: "Test",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: garry_account,
      in_reply_to_id: nil
    )

    assert eligible_post.eligible?, "Instance method should agree with scope"
    assert XPost.eligible.include?(eligible_post), "Scope should include this post"
  end

  test "for_user scope returns tweets from user's x_accounts" do
    garry = users(:garry_tan)
    garry_account = x_accounts(:garrytan)

    garry_post = XPost.create!(
      tweet_id: "for_user_test",
      author_username: "garrytan",
      author_id: "111",
      text: "Garry's tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: garry_account
    )

    other_post = XPost.create!(
      tweet_id: "for_user_other",
      author_username: "growsf",
      author_id: "222",
      text: "Other tweet",
      tweeted_at: 1.day.ago,
      raw_api_response: {},
      x_account: x_accounts(:growsf)
    )

    results = XPost.for_user(garry)
    assert results.include?(garry_post), "for_user should include tweets from user's x_accounts"
    assert_not results.include?(other_post), "for_user should exclude tweets from other x_accounts"
  end
end
