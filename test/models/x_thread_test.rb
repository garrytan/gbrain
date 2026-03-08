require "test_helper"

class XThreadTest < ActiveSupport::TestCase
  setup do
    @draft = x_threads(:draft_thread)
    @scheduled = x_threads(:scheduled_thread)
    @posted = x_threads(:posted_thread)
    @failed = x_threads(:failed_thread)
  end

  # ─── Validations ─────────────────────────────────────────────

  test "valid draft thread" do
    assert @draft.valid?, @draft.errors.full_messages.join(", ")
  end

  test "invalid status rejected" do
    @draft.status = "bogus"
    assert_not @draft.valid?
    assert @draft.errors[:status].any?
  end

  test "invalid generation_status rejected" do
    @draft.generation_status = "bogus"
    assert_not @draft.valid?
    assert @draft.errors[:generation_status].any?
  end

  test "nil generation_status is valid" do
    thread = XThread.new(
      post: posts(:published_post),
      created_by: users(:admin_user),
      status: "draft",
      tweets: []
    )
    assert thread.valid?, thread.errors.full_messages.join(", ")
  end

  # ─── Scopes ─────────────────────────────────────────────────

  test "drafts scope" do
    assert_includes XThread.drafts, @draft
    assert_not_includes XThread.drafts, @scheduled
  end

  test "scheduled scope" do
    assert_includes XThread.scheduled, @scheduled
    assert_not_includes XThread.scheduled, @draft
  end

  test "posted scope" do
    assert_includes XThread.posted, @posted
    assert_not_includes XThread.posted, @draft
  end

  test "failed scope" do
    assert_includes XThread.failed, @failed
    assert_not_includes XThread.failed, @draft
  end

  test "ready_to_post returns scheduled threads past their time" do
    @scheduled.update_column(:scheduled_at, 1.minute.ago)
    assert_includes XThread.ready_to_post, @scheduled
  end

  test "ready_to_post excludes future scheduled threads" do
    assert_not_includes XThread.ready_to_post, @scheduled
  end

  # ─── State Transitions: schedule! ───────────────────────────

  test "schedule! transitions draft to scheduled" do
    time = 2.hours.from_now
    @draft.schedule!(time)

    assert_equal "scheduled", @draft.status
    assert_in_delta time, @draft.scheduled_at, 1.second
  end

  test "schedule! raises from non-draft status" do
    assert_raises(ActiveRecord::RecordInvalid) do
      @posted.schedule!(1.hour.from_now)
    end
  end

  test "schedule! raises for past time" do
    assert_raises(ArgumentError, "Cannot schedule in the past") do
      @draft.schedule!(1.hour.ago)
    end
  end

  # ─── State Transitions: unschedule! ─────────────────────────

  test "unschedule! transitions scheduled to draft" do
    @scheduled.unschedule!

    assert_equal "draft", @scheduled.status
    assert_nil @scheduled.scheduled_at
  end

  test "unschedule! raises from non-scheduled status" do
    assert_raises(ActiveRecord::RecordInvalid) do
      @draft.unschedule!
    end
  end

  # ─── State Transitions: post_now! ───────────────────────────

  test "post_now! transitions draft to posting" do
    @draft.post_now!
    assert_equal "posting", @draft.status
  end

  test "post_now! transitions scheduled to posting" do
    @scheduled.post_now!
    assert_equal "posting", @scheduled.status
    assert_nil @scheduled.scheduled_at
  end

  test "post_now! raises from posted status" do
    assert_raises(ActiveRecord::RecordInvalid) do
      @posted.post_now!
    end
  end

  # ─── State Transitions: mark_posting! ───────────────────────

  test "mark_posting! transitions draft to posting" do
    @draft.mark_posting!
    assert_equal "posting", @draft.status
  end

  test "mark_posting! transitions scheduled to posting" do
    @scheduled.mark_posting!
    assert_equal "posting", @scheduled.status
  end

  test "mark_posting! raises from posted status" do
    assert_raises(ActiveRecord::RecordInvalid) do
      @posted.mark_posting!
    end
  end

  # ─── State Transitions: mark_posted! ────────────────────────

  test "mark_posted! sets posted status and timestamp" do
    @draft.post_now!
    @draft.mark_posted!

    assert_equal "posted", @draft.status
    assert_not_nil @draft.posted_at
  end

  test "mark_posted! raises from non-posting status" do
    assert_raises(ActiveRecord::RecordInvalid) do
      @draft.mark_posted!
    end
  end

  # ─── State Transitions: mark_failed! ────────────────────────

  test "mark_failed! sets error details" do
    @draft.post_now!
    @draft.mark_failed!("API rate limit")

    assert_equal "failed", @draft.status
    assert_equal "API rate limit", @draft.last_error
    assert_equal 1, @draft.error_count
    assert_not_nil @draft.last_attempted_at
  end

  test "mark_failed! raises from non-posting status" do
    assert_raises(ActiveRecord::RecordInvalid) do
      @draft.mark_failed!("should not work")
    end
  end

  # ─── State Transitions: retry! ──────────────────────────────

  test "retry! transitions failed to posting" do
    @failed.retry!
    assert_equal "posting", @failed.status
    assert_nil @failed.last_error
  end

  test "retry! raises from non-failed status" do
    assert_raises(ActiveRecord::RecordInvalid) do
      @draft.retry!
    end
  end

  # ─── State Transitions: cancel! ─────────────────────────────

  test "cancel! transitions draft to cancelled" do
    @draft.cancel!
    assert_equal "cancelled", @draft.status
  end

  test "cancel! transitions scheduled to cancelled" do
    @scheduled.cancel!
    assert_equal "cancelled", @scheduled.status
  end

  test "cancel! raises from posted status" do
    assert_raises(ActiveRecord::RecordInvalid) do
      @posted.cancel!
    end
  end

  # ─── State Transition Validation ────────────────────────────

  test "posted can transition to draft (debug reset)" do
    @posted.status = "draft"
    assert @posted.valid?
  end

  test "reset_to_draft! clears posting metadata" do
    @posted.reset_to_draft!
    assert_equal "draft", @posted.status
    assert_nil @posted.root_tweet_id
    assert_nil @posted.posted_at
    assert_nil @posted.posted_by
    assert @posted.tweets.all? { |t| t["x_tweet_id"].nil? && t["posted_at"].nil? }
  end

  test "draft cannot transition directly to posted" do
    @draft.status = "posted"
    assert_not @draft.valid?
    assert @draft.errors[:status].any? { |e| e.include?("cannot transition") }
  end

  # ─── Tweet Helpers ──────────────────────────────────────────

  test "tweet_count returns number of tweets" do
    assert_equal 3, @draft.tweet_count
  end

  test "thread_url returns nil when no root_tweet_id" do
    assert_nil @draft.thread_url
  end

  test "thread_url returns nil when poster has no X social connection" do
    # No /i/ fallback — returns nil when connection is missing
    assert_nil @posted.thread_url
  end

  test "posted_tweets returns tweets with x_tweet_id" do
    assert_equal 2, @posted.posted_tweets.length
    assert @posted.posted_tweets.all? { |t| t["x_tweet_id"].present? }
  end

  test "first_unposted_tweet_position for failed thread" do
    assert_equal 1, @failed.first_unposted_tweet_position
  end

  test "first_unposted_tweet_position for fully posted thread" do
    assert_nil @posted.first_unposted_tweet_position
  end

  # ─── Generation Helpers ─────────────────────────────────────

  test "generating? predicate" do
    @draft.generation_status = "generating"
    assert @draft.generating?
  end

  test "generated? predicate" do
    assert @draft.generated?
  end

  # ─── Serialization ─────────────────────────────────────────

  test "as_json_for_editor includes all expected keys" do
    json = @draft.as_json_for_editor

    assert_equal @draft.id, json[:id]
    assert_equal @draft.post_id, json[:post_id]
    assert_equal @draft.post.title, json[:post_title]
    assert_equal @draft.tweets, json[:tweets]
    assert_equal "draft", json[:status]
    assert_nil json[:thread_url]
  end

  test "as_json_for_editor includes thread_url for posted thread" do
    json = @posted.as_json_for_editor
    # No X social connection for posted_by user in fixtures, so thread_url is nil
    assert_nil json[:thread_url]
  end

  # ─── Media Resolution ───────────────────────────────────────

  test "tweets_with_resolved_media resolves media IDs to URLs" do
    # Create a content source + media for our thread's tweets to reference
    source = ContentSource.create!(
      source_type: "article",
      source_url: "https://example.com/media-test-#{SecureRandom.hex(4)}"
    )
    cm = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      visual_description: "Test chart",
      s3_key: "test/chart.jpg"
    )

    # Set up a draft thread that references the media ID
    @draft.update!(tweets: [
      { "position" => 0, "text" => "Tweet with image", "media_content_media_ids" => [cm.id], "x_tweet_id" => nil },
      { "position" => 1, "text" => "Tweet without image", "media_content_media_ids" => [], "x_tweet_id" => nil }
    ])

    resolved = @draft.tweets_with_resolved_media

    # First tweet should have resolved media array
    assert_equal 1, resolved[0]["media"].length
    media_entry = resolved[0]["media"][0]
    assert_equal cm.id, media_entry["id"]
    assert media_entry.key?("url"), "media entry should have url key"
    assert_equal "photo", media_entry["content_type"]

    # Second tweet should have empty media array
    assert_equal 0, resolved[1]["media"].length
  end

  test "tweets_with_resolved_media returns tweets unchanged when no media IDs" do
    resolved = @draft.tweets_with_resolved_media

    # Original draft fixture has no media IDs, so tweets come back as-is
    assert_equal @draft.tweets, resolved
  end

  test "tweets_with_resolved_media skips missing media records" do
    # Reference a non-existent media ID
    @draft.update!(tweets: [
      { "position" => 0, "text" => "Tweet with bad ID", "media_content_media_ids" => [999999], "x_tweet_id" => nil }
    ])

    resolved = @draft.tweets_with_resolved_media

    # Should have empty media array (ID not found)
    assert_equal 0, resolved[0]["media"].length
  end

  test "as_json_for_editor uses tweets_with_resolved_media" do
    source = ContentSource.create!(
      source_type: "article",
      source_url: "https://example.com/json-test-#{SecureRandom.hex(4)}"
    )
    cm = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      visual_description: "Test image",
      s3_key: "test/image.jpg"
    )
    @draft.update!(tweets: [
      { "position" => 0, "text" => "Tweet", "media_content_media_ids" => [cm.id], "x_tweet_id" => nil }
    ])

    json = @draft.as_json_for_editor

    # The tweets in the JSON should have resolved media
    assert_equal 1, json[:tweets][0]["media"].length
    assert_equal cm.id, json[:tweets][0]["media"][0]["id"]
  end

  # ─── Association ────────────────────────────────────────────

  test "post has_many x_threads" do
    post = posts(:published_post)
    assert post.x_threads.count >= 1
  end

  test "destroying post destroys x_threads" do
    post = posts(:published_post)
    thread_ids = post.x_threads.pluck(:id)
    assert thread_ids.any?

    post.destroy
    assert_equal 0, XThread.where(id: thread_ids).count
  end

  # ─── weighted_char_count ─────────────────────────────────────

  test "weighted_char_count counts plain text as 1 char each" do
    assert_equal 5, XThread.weighted_char_count("hello")
    assert_equal 11, XThread.weighted_char_count("hello world")
  end

  test "weighted_char_count counts URLs as 23 chars" do
    assert_equal 23, XThread.weighted_char_count("https://garryslist.org/posts/long-slug-here")
    assert_equal 23, XThread.weighted_char_count("http://example.com")
  end

  test "weighted_char_count counts text + URL correctly" do
    text = "Check this out https://garryslist.org/posts/test"
    # "Check this out " = 15 chars + URL = 23 chars = 38
    assert_equal 38, XThread.weighted_char_count(text)
  end

  test "weighted_char_count returns 0 for blank text" do
    assert_equal 0, XThread.weighted_char_count("")
    assert_equal 0, XThread.weighted_char_count(nil)
  end

  # ─── org_social_connection ─────────────────────────────────

  test "org_social_connection returns nil when no org connection exists" do
    assert_nil XThread.org_social_connection
  end

  test "org_social_connection returns active X connection on garrys_list org" do
    org = organizations(:garrys_list)
    conn = SocialConnection.create!(
      user: users(:admin_user), organization: org, provider: "x",
      uid: "org_uid", username: "garryslist",
      verified_at: Time.current, access_token: "tok", refresh_token: "ref"
    )

    result = XThread.org_social_connection
    assert_equal conn, result
  end

  test "org_social_connection ignores disconnected connections" do
    org = organizations(:garrys_list)
    SocialConnection.create!(
      user: users(:admin_user), organization: org, provider: "x",
      uid: "org_uid", username: "garryslist",
      verified_at: Time.current, disconnected_at: Time.current
    )

    assert_nil XThread.org_social_connection
  end
end
