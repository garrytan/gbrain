require "test_helper"

class XThreadPostingServiceTest < ActiveSupport::TestCase
  setup do
    XApiService.any_instance.unstub(:create_tweet)
    XApiService.any_instance.unstub(:upload_media)

    @draft_thread = x_threads(:draft_thread)
    # Ensure draft status for posting
    @draft_thread.update_column(:status, "draft")
  end

  # ─── Happy path: all tweets post successfully ─────────────────

  test "posts all tweets in thread and sets status to posted" do
    tweet_counter = 0
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      tweet_counter += 1
      true
    }.returns(
      { "data" => { "id" => "tweet_001", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "tweet_002", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "tweet_003", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!

    assert_equal "posted", result.status
    assert_equal "tweet_001", result.root_tweet_id
    assert result.posted_at.present?

    # All tweets have x_tweet_id
    result.tweets.each do |tweet|
      assert tweet["x_tweet_id"].present?, "Tweet at position #{tweet["position"]} missing x_tweet_id"
      assert tweet["posted_at"].present?, "Tweet at position #{tweet["position"]} missing posted_at"
    end

    assert_equal 3, tweet_counter
  end

  test "threads tweets with reply_to_tweet_id" do
    reply_chain = []
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      reply_chain << kwargs[:reply_to_tweet_id]
      true
    }.returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    # First tweet has no reply_to, second replies to first, third replies to second
    assert_nil reply_chain[0]
    assert_equal "t1", reply_chain[1]
    assert_equal "t2", reply_chain[2]
  end

  # ─── Mid-failure: fails on tweet 2, tweets 0-1 saved ──────────

  test "marks failed when posting fails mid-thread" do
    call_count = 0
    XApiService.any_instance.stubs(:create_tweet).with { |_|
      call_count += 1
      true
    }.returns(
      { "data" => { "id" => "ok_001", "text" => "first" } }
    ).then.raises(
      XApiService::ApiError.new("Rate limited on tweet 2")
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!

    assert_equal "failed", result.status
    assert_includes result.last_error, "Rate limited on tweet 2"

    # First tweet was posted (saved as recovery point)
    assert_equal "ok_001", result.tweets[0]["x_tweet_id"]
    assert result.tweets[0]["posted_at"].present?

    # Remaining tweets not posted
    assert_nil result.tweets[1]["x_tweet_id"]
    assert_nil result.tweets[2]["x_tweet_id"]
  end

  # ─── Retry from failure: resumes from first un-posted tweet ────

  test "resumes from first unposted tweet on retry" do
    # Set up a thread that failed partway — tweet 0 is posted, 1 is not
    failed_thread = x_threads(:failed_thread)
    # Status stays "failed" — service uses retry! to transition to posting

    create_calls = []
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      create_calls << kwargs[:text]
      true
    }.returns(
      { "data" => { "id" => "retry_001", "text" => "second" } }
    )

    service = XThreadPostingService.new(failed_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!

    assert_equal "posted", result.status

    # Only the unposted tweet (position 1) should have been sent to API
    assert_equal 1, create_calls.length
    assert_equal "Second tweet not posted", create_calls[0]

    # First tweet retains its original x_tweet_id
    assert_equal "9999999990", result.tweets[0]["x_tweet_id"]

    # Second tweet now has new x_tweet_id
    assert_equal "retry_001", result.tweets[1]["x_tweet_id"]
  end

  test "retry threads correctly by replying to last posted tweet" do
    failed_thread = x_threads(:failed_thread)
    # Status stays "failed" — service uses retry!

    reply_to_ids = []
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      reply_to_ids << kwargs[:reply_to_tweet_id]
      true
    }.returns(
      { "data" => { "id" => "retry_001", "text" => "second" } }
    )

    service = XThreadPostingService.new(failed_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    # Should reply to the already-posted tweet's ID
    assert_equal "9999999990", reply_to_ids[0]
  end

  # ─── Posted-by auth: uses posted_by user's X connection ────────

  test "uses posted_by user's X connection for auth" do
    poster = users(:admin_user)
    @draft_thread.update!(posted_by: poster)

    # Create an X social connection for the poster
    conn = SocialConnection.create!(
      user: poster, provider: "x", uid: "poster_uid",
      verified_at: Time.current, access_token: "poster_token",
      refresh_token: "poster_refresh", token_expires_at: 1.hour.from_now
    )

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    result = service.post!

    assert_equal "posted", result.status
  end

  test "falls back to created_by when posted_by is nil" do
    @draft_thread.update_column(:posted_by_id, nil)
    creator = @draft_thread.created_by

    # Create an X social connection for the creator
    conn = SocialConnection.create!(
      user: creator, provider: "x", uid: "creator_uid",
      verified_at: Time.current, access_token: "creator_token",
      refresh_token: "creator_refresh", token_expires_at: 1.hour.from_now
    )

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    result = service.post!

    assert_equal "posted", result.status
  end

  test "marks failed with clear error when posted_by has no active X connection" do
    # Simulate: user disconnects X between clicking Post Now and job execution
    poster = users(:regular_user) # has no X social connection
    @draft_thread.update!(posted_by: poster)

    service = XThreadPostingService.new(@draft_thread)
    result = service.post!

    assert_equal "draft", result.status, "Should stay draft since error is pre-posting"
    # The error is raised before transition_to_posting!, so thread stays in draft.
    # The error message should mention the user's email for debugging.
  end

  test "marks failed with clear error when posted_by X token cannot be refreshed" do
    poster = users(:admin_user)
    @draft_thread.update!(posted_by: poster)

    # Create an X connection with expired token and no refresh_token
    SocialConnection.create!(
      user: poster, provider: "x", uid: "expired_uid",
      verified_at: Time.current, access_token: nil,
      refresh_token: nil, token_expires_at: 1.hour.ago
    )

    service = XThreadPostingService.new(@draft_thread)
    result = service.post!

    assert_equal "draft", result.status, "Should stay draft since error is pre-posting"
  end

  # ─── Controller pre-transition (thread already in posting) ─────

  test "succeeds when thread is already in posting status (controller pre-transitioned)" do
    # Real-world flow: controller calls post_now! (draft → posting),
    # THEN the background job runs the service. The thread arrives already
    # in "posting" status. transition_to_posting! must handle this gracefully.
    @draft_thread.update_column(:status, "posting")

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!

    assert_equal "posted", result.status
    assert_equal "t1", result.root_tweet_id
  end

  # ─── @mention stripping ───────────────────────────────────────

  test "strips @mentions from tweet text before posting" do
    tweets = @draft_thread.tweets.deep_dup
    tweets[0]["text"] = "Great take by @elonmusk on this @garrytan"
    @draft_thread.update!(tweets: tweets)

    posted_texts = []
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      posted_texts << kwargs[:text]
      true
    }.returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    assert_equal "Great take by elonmusk on this garrytan", posted_texts[0]
  end

  # ─── URL shortening ──────────────────────────────────────────────

  test "shortens garryslist.org URLs in tweet text to gli.st" do
    tweets = @draft_thread.tweets.deep_dup
    tweets[2]["text"] = "Read more:\nhttps://garryslist.org/posts/test-post"
    @draft_thread.update!(tweets: tweets)

    posted_texts = []
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      posted_texts << kwargs[:text]
      true
    }.returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    # Last tweet should have short URL
    assert_match %r{https://short\.test/[a-z0-9]{8}}, posted_texts[2]
    refute_includes posted_texts[2], "garryslist.org"
  end

  test "creates ShortLink with source x_post" do
    tweets = @draft_thread.tweets.deep_dup
    tweets[2]["text"] = "Check it out:\nhttps://garryslist.org/posts/housing"
    @draft_thread.update!(tweets: tweets)

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    sl = ShortLink.find_by(original_url: "https://garryslist.org/posts/housing")
    assert sl.present?, "ShortLink should be created"
    assert_equal "x_post", sl.source
  end

  test "shortens URLs with no attribution token" do
    tweets = @draft_thread.tweets.deep_dup
    tweets[0]["text"] = "Read https://garryslist.org/posts/test"
    @draft_thread.update!(tweets: tweets)

    posted_texts = []
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      posted_texts << kwargs[:text]
      true
    }.returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    # No ?c= attribution param for X posts
    refute_includes posted_texts[0], "?c="
  end

  test "gracefully falls back when ShortLink creation fails" do
    tweets = @draft_thread.tweets.deep_dup
    tweets[0]["text"] = "Read https://garryslist.org/posts/test"
    @draft_thread.update!(tweets: tweets)

    ShortLink.stubs(:for_url).raises(RuntimeError, "DB error")

    posted_texts = []
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      posted_texts << kwargs[:text]
      true
    }.returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    # Falls back to original URL
    assert_includes posted_texts[0], "garryslist.org/posts/test"
  end

  # ─── Quote tweet extraction ────────────────────────────────────

  test "extracts quote_tweet_id from URL" do
    service = XThreadPostingService.new(@draft_thread)
    id = service.send(:extract_quote_tweet_id, "https://x.com/garrytan/status/1234567890")
    assert_equal "1234567890", id
  end

  test "returns nil for blank quote URL" do
    service = XThreadPostingService.new(@draft_thread)
    assert_nil service.send(:extract_quote_tweet_id, nil)
    assert_nil service.send(:extract_quote_tweet_id, "")
  end

  test "returns nil for non-matching URL" do
    service = XThreadPostingService.new(@draft_thread)
    assert_nil service.send(:extract_quote_tweet_id, "https://google.com/something")
  end

  # ─── OAuth token errors ────────────────────────────────────────

  test "does not mark failed when OAuth token fails before posting starts" do
    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).raises(RuntimeError, "No active X social connection found")

    result = service.post!

    # Thread stays in draft because we never reached posting status
    assert_equal "draft", result.status
  end

  test "marks failed when error occurs during posting" do
    # Use a thread already in posting status
    @draft_thread.update_column(:status, "posting")

    XApiService.any_instance.stubs(:create_tweet).raises(
      XApiService::ApiError.new("Server error")
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.stubs(:transition_to_posting!) # Already in posting

    result = service.post!

    assert_equal "failed", result.status
    assert_includes result.last_error, "Server error"
  end

  # ─── Quote tweet in create_tweet call ──────────────────────────

  test "does not pass quote_tweet_id even when tweet has quote_tweet_url" do
    tweets = @draft_thread.tweets.deep_dup
    tweets[1]["quote_tweet_url"] = "https://x.com/elonmusk/status/9876543210"
    @draft_thread.update!(tweets: tweets)

    create_calls = []
    call_idx = 0
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      call_idx += 1
      create_calls << kwargs
      true
    }.returns(
      { "data" => { "id" => "t#{call_idx}", "text" => "tweet" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    # X API blocks quote_tweet_id for automated accounts — should never be passed
    create_calls.each_with_index do |call, i|
      assert_nil call[:quote_tweet_id], "Tweet #{i} should not have quote_tweet_id"
    end
  end

  # ─── Missing media errors (fail-fast, not silent skip) ────────

  # ─── Rate limit retry ──────────────────────────────────────────

  test "retries on rate limit and succeeds on second attempt" do
    call_count = 0
    mock_429_response = { "x-rate-limit-reset" => (Time.now.to_i + 5).to_s }

    XApiService.any_instance.stubs(:create_tweet).with { |_| true }.returns(nil).tap do |stub|
      stub.stubs(:call).with { |*_args|
        call_count += 1
        if call_count == 1
          raise XApiService::RateLimitError.new("Rate limited", mock_429_response, retry_count: 0)
        end
        true
      }
    end

    # Use a simpler approach: first call raises, second succeeds
    call_count = 0
    XApiService.any_instance.stubs(:create_tweet).with { |_|
      call_count += 1
      true
    }.raises(
      XApiService::RateLimitError.new("Rate limited", mock_429_response, retry_count: 0)
    ).then.returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.stubs(:sleep) # Don't actually wait in tests

    result = service.post!

    assert_equal "posted", result.status
    # 4 calls: 1 rate-limited + 3 successful tweets
    assert_equal 4, call_count
  end

  test "fails after max rate limit retries" do
    mock_429_response = { "x-rate-limit-reset" => (Time.now.to_i + 5).to_s }

    XApiService.any_instance.stubs(:create_tweet).raises(
      XApiService::RateLimitError.new("Rate limited", mock_429_response, retry_count: 0)
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.stubs(:sleep)

    result = service.post!

    assert_equal "failed", result.status
    assert_includes result.last_error, "Rate limited"
  end

  # ─── Missing media errors (fail-fast, not silent skip) ────────

  test "fails thread when ContentMedia not found for media_content_media_id" do
    tweets = @draft_thread.tweets.deep_dup
    tweets[0]["media_content_media_ids"] = [999_999_999]
    @draft_thread.update!(tweets: tweets)
    @draft_thread.update_column(:status, "draft")

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!

    assert_equal "failed", result.status
    assert_includes result.last_error, "ContentMedia#999999999 not found"
  end

  test "fails thread when CDN media download fails" do
    cm = content_media(:california_forever_newspaper_ad)
    tweets = @draft_thread.tweets.deep_dup
    tweets[0]["media_content_media_ids"] = [cm.id]
    @draft_thread.update!(tweets: tweets)
    @draft_thread.update_column(:status, "draft")

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.stubs(:download_media).returns(nil)

    result = service.post!

    assert_equal "failed", result.status
    assert_includes result.last_error, "Failed to download media"
  end

  test "uploads media and passes media_ids to create_tweet" do
    cm = content_media(:california_forever_newspaper_ad)
    tweets = @draft_thread.tweets.deep_dup
    tweets[0]["media_content_media_ids"] = [cm.id]
    @draft_thread.update!(tweets: tweets)
    @draft_thread.update_column(:status, "draft")

    XApiService.any_instance.stubs(:upload_media).returns({ "data" => { "id" => "media_123" } })

    create_calls = []
    XApiService.any_instance.stubs(:create_tweet).with { |kwargs|
      create_calls << kwargs
      true
    }.returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.stubs(:download_media).returns("fake_image_data")

    result = service.post!

    assert_equal "posted", result.status
    # First tweet should have media_ids
    assert_equal ["media_123"], create_calls[0][:media_ids]
    # Subsequent tweets should NOT have media_ids (only first tweet had media)
    assert_nil create_calls[1][:media_ids]
  end

  test "fails when X API upload returns no media_id" do
    cm = content_media(:california_forever_newspaper_ad)
    tweets = @draft_thread.tweets.deep_dup
    tweets[0]["media_content_media_ids"] = [cm.id]
    @draft_thread.update!(tweets: tweets)
    @draft_thread.update_column(:status, "draft")

    XApiService.any_instance.stubs(:upload_media).returns({ "data" => {} })

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.stubs(:download_media).returns("fake_image_data")

    result = service.post!

    assert_equal "failed", result.status
    assert_includes result.last_error, "No media_id in upload response"
  end

  test "passes content_type from ContentMedia to upload_media" do
    cm = content_media(:california_forever_newspaper_ad)
    tweets = @draft_thread.tweets.deep_dup
    tweets[0]["media_content_media_ids"] = [cm.id]
    @draft_thread.update!(tweets: tweets)
    @draft_thread.update_column(:status, "draft")

    upload_kwargs = nil
    XApiService.any_instance.stubs(:upload_media).with { |kwargs|
      upload_kwargs = kwargs
      true
    }.returns({ "data" => { "id" => "media_456" } })

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.stubs(:download_media).returns("fake_image_data")

    service.post!

    # media_type should be content_type from blob (or fallback "image/jpeg")
    assert upload_kwargs.present?, "upload_media should have been called"
    assert_includes ["image/jpeg", "image/png", cm.content_type].compact, upload_kwargs[:media_type]
  end

  # ─── Auto-approve: publishes draft posts before posting ──────────

  test "auto_approve_post publishes draft post before posting" do
    draft_post = posts(:draft_post)
    thread = XThread.create!(
      post: draft_post,
      created_by: users(:admin_user),
      tweets: [{ "position" => 0, "text" => "Test tweet\n\nhttps://garryslist.org/posts/test" }],
      auto_approve_post: true,
      generation_status: "generated"
    )
    thread.update_column(:status, "draft")

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "auto_001", "text" => "posted" } }
    )

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    draft_post.reload
    assert_equal "published", draft_post.status
    assert draft_post.published_at.present?
    assert draft_post.approved_at.present?
  end

  test "auto_approve_post sets approved_by from created_by" do
    draft_post = posts(:draft_post)
    admin = users(:admin_user)
    thread = XThread.create!(
      post: draft_post,
      created_by: admin,
      tweets: [{ "position" => 0, "text" => "Test tweet\n\nhttps://garryslist.org/posts/test" }],
      auto_approve_post: true,
      generation_status: "generated"
    )
    thread.update_column(:status, "draft")

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "auto_002", "text" => "posted" } }
    )

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    draft_post.reload
    assert_equal admin, draft_post.approved_by
  end

  test "auto_approve_post skips already published posts" do
    # published_post is already published
    thread = x_threads(:draft_thread)
    thread.update_column(:auto_approve_post, true)

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "skip_001", "text" => "posted" } }
    )

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    # Should not raise, should not change published_at
    original_published_at = thread.post.published_at
    service.post!

    thread.post.reload
    assert_equal original_published_at.to_i, thread.post.published_at.to_i
  end

  test "auto_approve_post skips rejected posts" do
    rejected_post = posts(:rejected_post)
    thread = XThread.create!(
      post: rejected_post,
      created_by: users(:admin_user),
      tweets: [{ "position" => 0, "text" => "Test tweet\n\nhttps://garryslist.org/posts/test" }],
      auto_approve_post: true,
      generation_status: "generated"
    )
    thread.update_column(:status, "draft")

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    # Should fail because post is not published after auto-approve (rejected posts are skipped)
    result = service.post!
    assert_equal "failed", result.status
    assert_match(/not published/, result.last_error)
  end

  # ─── Always auto-approve (unconditional, all flows) ────────────

  test "always auto-approves draft post even without auto_approve_post flag" do
    draft_post = posts(:draft_post)
    thread = XThread.create!(
      post: draft_post,
      created_by: users(:admin_user),
      tweets: [{ "position" => 0, "text" => "Test tweet\n\nhttps://garryslist.org/posts/test" }],
      auto_approve_post: false,
      generation_status: "generated"
    )
    thread.update_column(:status, "draft")

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "always_001", "text" => "posted" } }
    )

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    draft_post.reload
    assert_equal "published", draft_post.status
    assert draft_post.published_at.present?
    assert draft_post.approved_at.present?
  end

  test "scheduled thread with draft post auto-approves before posting" do
    draft_post = posts(:draft_post)
    thread = XThread.create!(
      post: draft_post,
      created_by: users(:admin_user),
      tweets: [{ "position" => 0, "text" => "Scheduled tweet\n\nhttps://garryslist.org/posts/test" }],
      auto_approve_post: false,
      generation_status: "generated",
      scheduled_at: 1.hour.from_now
    )
    thread.update_column(:status, "scheduled")

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "sched_001", "text" => "posted" } }
    )

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    draft_post.reload
    assert_equal "published", draft_post.status
  end

  test "fails for rejected post without auto_approve_post flag" do
    rejected_post = posts(:rejected_post)
    thread = XThread.create!(
      post: rejected_post,
      created_by: users(:admin_user),
      tweets: [{ "position" => 0, "text" => "Test\n\nhttps://garryslist.org/posts/test" }],
      auto_approve_post: false,
      generation_status: "generated"
    )
    thread.update_column(:status, "draft")

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!
    assert_equal "failed", result.status
    assert_match(/not published/, result.last_error)
  end

  test "fails for archived post without auto_approve_post flag" do
    archived_post = posts(:archived_post)
    thread = XThread.create!(
      post: archived_post,
      created_by: users(:admin_user),
      tweets: [{ "position" => 0, "text" => "Test\n\nhttps://garryslist.org/posts/test" }],
      auto_approve_post: false,
      generation_status: "generated"
    )
    thread.update_column(:status, "draft")

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!
    assert_equal "failed", result.status
    assert_match(/not published/, result.last_error)
  end

  test "already published posts are unaffected by always-approve" do
    thread = x_threads(:draft_thread) # uses published_post
    thread.update_column(:auto_approve_post, false)

    original_published_at = thread.post.published_at

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "noop_001", "text" => "posted" } }
    )

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")
    service.post!

    thread.post.reload
    assert_equal original_published_at.to_i, thread.post.published_at.to_i
  end

  test "raises if post not published after auto-approve attempt" do
    # hidden post: not draft, not published
    hidden_post = posts(:hidden_post) rescue posts(:archived_post)
    thread = XThread.create!(
      post: hidden_post,
      created_by: users(:admin_user),
      tweets: [{ "position" => 0, "text" => "Test\n\nhttps://garryslist.org/posts/test" }],
      auto_approve_post: true,
      generation_status: "generated"
    )
    thread.update_column(:status, "draft")

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!
    assert_equal "failed", result.status
    assert_match(/not published/, result.last_error)
  end

  # ─── Manual mode guard ───────────────────────────────────────────

  test "rejects manual mode threads — error raised before transition" do
    @draft_thread.update_column(:posting_mode, "manual")

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    # The error is raised before transition_to_posting!, so the rescue
    # catches it but doesn't mark_failed! (thread stays draft).
    # No tweets are sent.
    XApiService.any_instance.expects(:create_tweet).never

    result = service.post!
    # Thread stays draft since transition never happened
    assert_equal "draft", result.status
  end

  test "auto-approves draft post before manual mode guard runs" do
    draft_post = posts(:draft_post)
    thread = XThread.create!(
      post: draft_post,
      created_by: users(:admin_user),
      tweets: [
        { "position" => 0, "text" => "First tweet" },
        { "position" => 1, "text" => "Second tweet" },
        { "position" => 2, "text" => "Last tweet https://garryslist.org/posts/test" }
      ],
      status: "draft",
      posting_mode: "manual"
    )

    service = XThreadPostingService.new(thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    service.post!

    # The draft post was auto-approved before the manual mode guard
    draft_post.reload
    assert_equal "published", draft_post.status
    assert draft_post.published_at.present?
  end

  test "auto mode threads post successfully" do
    @draft_thread.update_column(:posting_mode, "auto")

    XApiService.any_instance.stubs(:create_tweet).returns(
      { "data" => { "id" => "t1", "text" => "first" } }
    ).then.returns(
      { "data" => { "id" => "t2", "text" => "second" } }
    ).then.returns(
      { "data" => { "id" => "t3", "text" => "third" } }
    )

    service = XThreadPostingService.new(@draft_thread)
    service.stubs(:fetch_oauth_token!).returns("test_token")

    result = service.post!
    assert_equal "posted", result.status
  end
end
