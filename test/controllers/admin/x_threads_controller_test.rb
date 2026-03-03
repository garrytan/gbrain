require "test_helper"

class Admin::XThreadsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @thread = x_threads(:draft_thread)
  end

  # ─── Index ─────────────────────────────────────────────────────

  test "index shows all threads" do
    get admin_x_threads_path
    assert_response :success
    assert_select "table"
  end

  test "index has responsive layout with desktop table and mobile cards" do
    get admin_x_threads_path
    assert_response :success

    # Desktop table (hidden on mobile via CSS, but present in DOM)
    assert_select ".hidden.md\\:block.admin-card" do
      assert_select "table.admin-table"
      assert_select "th", text: "Post"
      assert_select "th", text: "Status"
      assert_select "th", text: "Tweets"
    end

    # Mobile cards (hidden on desktop via CSS, but present in DOM)
    assert_select ".md\\:hidden.admin-card"

    # Status badges use admin-badge classes
    assert_select ".admin-badge"
  end

  test "index requires admin" do
    sign_out
    sign_in_as(users(:regular_user))
    get admin_x_threads_path
    assert_response :redirect
  end

  # ─── Show ──────────────────────────────────────────────────────

  test "show renders HTML with react mount" do
    get admin_x_thread_path(@thread)
    assert_response :success
    assert_select "#x-thread-designer"
  end

  test "show returns JSON" do
    get admin_x_thread_path(@thread, format: :json)
    assert_response :success
    json = JSON.parse(response.body)
    assert json["thread"]["id"].present?
    assert json["thread"]["tweets"].is_a?(Array)
  end

  # ─── Create ────────────────────────────────────────────────────

  # Create auto-designs: mines all atoms and assembles with Opus 4.6 + thinking.
  # User goes straight to editor. Can go back to atoms to re-select if needed.
  test "create with post_id" do
    post_obj = posts(:published_post)

    assert_enqueued_with(job: XThreadAutoDesignJob) do
      post admin_x_threads_path(post_id: post_obj.id, format: :json)
    end

    assert_response :created
    json = JSON.parse(response.body)
    assert_equal "draft", json["thread"]["status"]
    assert_equal "generating", json["thread"]["generation_status"],
      "Thread starts generating — auto-design runs in background"
  end

  test "create with direction stores it and passes to auto-design job" do
    post_record = posts(:published_post)

    assert_enqueued_with(job: XThreadAutoDesignJob, args: ->(args) {
      args[1][:direction] == "focus on the housing data"
    }) do
      post admin_x_threads_path(post_id: post_record.id, direction: "focus on the housing data", format: :json)
    end

    assert_response :created
    thread = XThread.last
    assert_equal "focus on the housing data", thread.direction
  end

  test "create with empty direction works" do
    post_record = posts(:published_post)

    post admin_x_threads_path(post_id: post_record.id, direction: "", format: :json)

    assert_response :created
    thread = XThread.last
    assert thread.direction.blank?
  end

  test "create via HTML redirects to thread" do
    post_record = posts(:published_post)

    post admin_x_threads_path(post_id: post_record.id)

    thread = XThread.last
    assert_redirected_to admin_x_thread_path(thread)
  end

  test "create returns 404 for missing post" do
    post admin_x_threads_path(post_id: 999999, format: :json)
    assert_response :not_found
  end

  test "create auto-designs with XThreadAutoDesignJob" do
    post_record = posts(:published_post)

    assert_enqueued_with(job: XThreadAutoDesignJob) do
      post admin_x_threads_path(post_id: post_record.id, format: :json)
    end

    thread = XThread.last
    assert_equal "generating", thread.generation_status,
      "Thread should start generating — auto-design mines atoms and assembles"
  end

  # ─── Update (auto-save) ───────────────────────────────────────

  test "update saves tweets" do
    new_tweets = @thread.tweets.map { |t| t.merge("text" => "Updated: #{t["text"]}") }

    patch admin_x_thread_path(@thread, format: :json),
      params: { x_thread: { tweets: new_tweets } },
      as: :json

    assert_response :success
    @thread.reload
    assert @thread.tweets[0]["text"].start_with?("Updated:")
  end

  # ─── Destroy ───────────────────────────────────────────────────

  test "destroy deletes thread" do
    assert_difference("XThread.count", -1) do
      delete admin_x_thread_path(@thread, format: :json)
    end
    assert_response :success
  end

  # ─── Regenerate ────────────────────────────────────────────────

  test "regenerate enqueues design job" do
    assert_enqueued_with(job: XThreadDesignJob) do
      post regenerate_admin_x_thread_path(@thread, format: :json),
        params: { direction: "Make it spicier" }
    end

    assert_response :success
    @thread.reload
    assert_equal "Make it spicier", @thread.direction
  end

  # Regression: regenerate must set generation_status SYNCHRONOUSLY before returning
  # the JSON response. The background job sets it too, but that's a race condition —
  # the response arrives before the job runs, so React sees stale status and never polls.
  test "regenerate sets generation_status=generating in response before job runs" do
    assert_enqueued_with(job: XThreadDesignJob) do
      post regenerate_admin_x_thread_path(@thread, format: :json),
        params: { direction: "Focus on housing" }
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generating", json["thread"]["generation_status"],
      "JSON response must include generation_status='generating' so React starts polling"

    @thread.reload
    assert_equal "generating", @thread.generation_status,
      "DB must also have generation_status='generating' before job runs"
  end

  test "regenerate without direction preserves existing direction" do
    @thread.update!(direction: "original direction")

    assert_enqueued_with(job: XThreadDesignJob) do
      post regenerate_admin_x_thread_path(@thread, format: :json)
    end

    @thread.reload
    assert_equal "original direction", @thread.direction,
      "Regenerating without new direction should keep existing direction"
    assert_equal "generating", @thread.generation_status
  end

  # ─── Edit tweet ────────────────────────────────────────────────

  test "edit_tweet rewrite_to_fit" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Short tweet" })

    post edit_tweet_admin_x_thread_path(@thread, format: :json),
      params: { position: 0, action_type: "rewrite_to_fit" }

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "Short tweet", json["thread"]["tweets"][0]["text"]
  end

  test "edit_tweet split" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Part A\n---\nPart B" })

    post edit_tweet_admin_x_thread_path(@thread, format: :json),
      params: { position: 0, action_type: "split" }

    assert_response :success
    json = JSON.parse(response.body)
    assert json["thread"]["tweets"].length > 3  # Was 3, now split
  end

  test "edit_tweet returns error for unknown action" do
    post edit_tweet_admin_x_thread_path(@thread, format: :json),
      params: { position: 0, action_type: "unknown" }

    assert_response :unprocessable_entity
  end

  # ─── Generation status ────────────────────────────────────────

  test "generation_status returns current status" do
    @thread.update!(generation_status: "generating")

    get generation_status_admin_x_thread_path(@thread, format: :json)
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generating", json["generation_status"]
  end

  # ─── Schedule/Unschedule ───────────────────────────────────────

  test "schedule sets scheduled_at and status" do
    post schedule_admin_x_thread_path(@thread, format: :json),
      params: { scheduled_at: 2.hours.from_now.iso8601 }

    assert_response :success
    @thread.reload
    assert_equal "scheduled", @thread.status
    assert @thread.scheduled_at.present?
  end

  test "unschedule resets to draft" do
    thread = x_threads(:scheduled_thread)

    post unschedule_admin_x_thread_path(thread, format: :json)

    assert_response :success
    thread.reload
    assert_equal "draft", thread.status
    assert_nil thread.scheduled_at
  end

  # ─── Post now ──────────────────────────────────────────────────

  test "post_now enqueues posting job" do
    assert_enqueued_with(job: XThreadPostJob) do
      post post_now_admin_x_thread_path(@thread, format: :json)
    end

    assert_response :success
    @thread.reload
    assert_equal "posting", @thread.status
  end

  # ═══════════════════════════════════════════════════════════
  # P0: Error paths that silently fail
  # ═══════════════════════════════════════════════════════════

  test "edit_tweet regenerate action works" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Regenerated tweet text" })

    post edit_tweet_admin_x_thread_path(@thread, format: :json),
      params: { position: 0, action_type: "regenerate" }

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "Regenerated tweet text", json["thread"]["tweets"][0]["text"]
  end

  test "upload_media returns 422 when no file" do
    post upload_media_admin_x_thread_path(@thread, format: :json)

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "No file provided", json["error"]
  end

  test "upload_media returns 422 for invalid file type" do
    file = fixture_file_upload("test/fixtures/files/test.txt", "text/plain")

    post upload_media_admin_x_thread_path(@thread, format: :json),
      params: { file: file }

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "Invalid file type", json["error"]
  end

  test "schedule rejects past time with 422" do
    post schedule_admin_x_thread_path(@thread, format: :json),
      params: { scheduled_at: 1.hour.ago.iso8601 }

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert json["error"].present?
  end

  test "show returns 404 for non-existent thread" do
    get admin_x_thread_path(id: 999999, format: :json)
    assert_response :not_found
  end

  # ═══════════════════════════════════════════════════════════
  # P1: State integrity
  # ═══════════════════════════════════════════════════════════

  test "update saves direction changes" do
    patch admin_x_thread_path(@thread, format: :json),
      params: { x_thread: { direction: "Focus on housing angle" } },
      as: :json

    assert_response :success
    @thread.reload
    assert_equal "Focus on housing angle", @thread.direction
  end

  test "create with post_url finds post by slug" do
    post_record = posts(:published_post)

    assert_enqueued_with(job: XThreadAutoDesignJob) do
      post admin_x_threads_path(post_url: "/posts/#{post_record.slug}", format: :json)
    end

    assert_response :created
  end

  test "generation_status returns failed with last_error" do
    @thread.update!(generation_status: "failed", last_error: "API connection failed")

    get generation_status_admin_x_thread_path(@thread, format: :json)
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "failed", json["generation_status"]
    assert_equal "API connection failed", json["thread"]["last_error"]
  end

  test "generation_status returns idle when null" do
    @thread.update!(generation_status: nil)

    get generation_status_admin_x_thread_path(@thread, format: :json)
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "idle", json["generation_status"]
  end

  # ═══════════════════════════════════════════════════════════
  # P2: Authorization + edge cases
  # ═══════════════════════════════════════════════════════════

  test "create requires admin" do
    sign_out
    sign_in_as(users(:regular_user))

    post_record = posts(:published_post)
    post admin_x_threads_path(post_id: post_record.id, format: :json)

    assert_response :redirect
  end

  test "regenerate requires admin" do
    sign_out
    sign_in_as(users(:regular_user))

    post regenerate_admin_x_thread_path(@thread, format: :json),
      params: { direction: "test" }

    assert_response :redirect
  end

  test "destroy via HTML redirects with notice" do
    delete admin_x_thread_path(@thread)

    assert_redirected_to admin_x_threads_path
  end

  test "edit_tweet with service error returns 500" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).raises(RuntimeError, "LLM service down")

    assert_raises(RuntimeError) do
      post edit_tweet_admin_x_thread_path(@thread, format: :json),
        params: { position: 0, action_type: "regenerate" }
    end
  end

  test "upload_media creates ContentMedia and returns JSON" do
    file = fixture_file_upload("test/fixtures/files/test_image.png", "image/png")

    assert_difference("ContentMedia.count", 1) do
      post upload_media_admin_x_thread_path(@thread, format: :json),
        params: { file: file }
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?
    assert_equal "image/png", json["content_type"]
  end

  test "regenerate with empty string direction preserves existing" do
    @thread.update!(direction: "original direction")

    assert_enqueued_with(job: XThreadDesignJob) do
      post regenerate_admin_x_thread_path(@thread, format: :json),
        params: { direction: "" }
    end

    @thread.reload
    assert_equal "original direction", @thread.direction,
      "Empty string direction should not overwrite existing direction"
  end

  # ═══════════════════════════════════════════════════════════
  # X connection status in JSON responses
  # ═══════════════════════════════════════════════════════════

  test "show JSON includes x_connection status when X not connected" do
    get admin_x_thread_path(@thread, format: :json)
    assert_response :success

    json = JSON.parse(response.body)
    assert json.key?("x_connection"), "Response should include x_connection"
    assert_equal false, json["x_connection"]["connected"]
    assert_equal false, json["x_connection"]["has_valid_token"]
    assert_nil json["x_connection"]["avatar_url"]
    assert_equal "/account", json["x_connection"]["account_url"]
  end

  test "show JSON includes x_connection status when X is connected" do
    SocialConnection.create!(
      user: @admin, provider: "x", uid: "admin_x_uid",
      verified_at: Time.current, access_token: "token",
      refresh_token: "refresh", token_expires_at: 1.hour.from_now,
      profile_image_url: "https://pbs.twimg.com/admin.jpg"
    )

    get admin_x_thread_path(@thread, format: :json)
    assert_response :success

    json = JSON.parse(response.body)
    assert_equal true, json["x_connection"]["connected"]
    assert_equal true, json["x_connection"]["has_valid_token"]
    assert_equal "https://pbs.twimg.com/admin.jpg", json["x_connection"]["avatar_url"]
  end

  test "post_now sets posted_by to current_user" do
    assert_nil @thread.posted_by_id

    assert_enqueued_with(job: XThreadPostJob) do
      post post_now_admin_x_thread_path(@thread, format: :json)
    end

    @thread.reload
    assert_equal @admin.id, @thread.posted_by_id
    assert_equal "posting", @thread.status
  end

  # ═══════════════════════════════════════════════════════════
  # Quote tweet preview
  # ═══════════════════════════════════════════════════════════

  test "quote_tweet_preview returns data for cached XPost" do
    x_post = XPost.create!(
      tweet_id: "1234567890",
      author_username: "sfstandard",
      text: "Housing costs hit all-time high in San Francisco",
      tweeted_at: 1.day.ago,
      x_account: x_accounts(:garrytan),
      raw_api_response: {
        "author" => { "name" => "SF Standard", "profile_image_url" => "https://pbs.twimg.com/profile/sf.jpg" },
        "_media_includes" => [{ "url" => "https://pbs.twimg.com/media/housing.jpg" }]
      }
    )

    get quote_tweet_preview_admin_x_threads_path(format: :json, url: "https://x.com/sfstandard/status/1234567890")

    assert_response :success
    json = JSON.parse(response.body)
    assert json["found"]
    assert_equal "sfstandard", json["author_username"]
    assert_equal "SF Standard", json["author_name"]
    assert_equal "https://pbs.twimg.com/profile/sf.jpg", json["author_avatar_url"]
    assert_includes json["text"], "Housing costs"
    assert_equal "https://pbs.twimg.com/media/housing.jpg", json["media_url"]
    assert_equal "https://x.com/sfstandard/status/1234567890", json["tweet_url"]
  end

  test "quote_tweet_preview returns found false for unknown tweet" do
    XPost.stubs(:retrieve).returns(nil)

    get quote_tweet_preview_admin_x_threads_path(format: :json, url: "https://x.com/nobody/status/9999999999")

    assert_response :success
    json = JSON.parse(response.body)
    refute json["found"]
  end

  test "quote_tweet_preview returns 422 for invalid URL" do
    get quote_tweet_preview_admin_x_threads_path(format: :json, url: "not-a-tweet-url")

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_equal "Invalid URL", json["error"]
  end

  test "quote_tweet_preview handles XPost with empty raw_api_response" do
    XPost.create!(
      tweet_id: "1111111111",
      author_username: "oldtweet",
      text: "An older cached tweet with no raw data",
      tweeted_at: 30.days.ago,
      x_account: x_accounts(:garrytan),
      raw_api_response: {}
    )

    get quote_tweet_preview_admin_x_threads_path(format: :json, url: "https://x.com/oldtweet/status/1111111111")

    assert_response :success
    json = JSON.parse(response.body)
    assert json["found"]
    assert_equal "oldtweet", json["author_username"]
    assert_equal "oldtweet", json["author_name"], "Falls back to author_username when raw data missing"
    assert_nil json["author_avatar_url"]
    assert_nil json["media_url"]
    assert_includes json["text"], "older cached tweet"
  end

  # ─── Quick Compose ────────────────────────────────────────────

  test "quick_compose creates single-tweet XThread" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '{"tweet_text": "Breaking: test tweet", "strategy": "custom"}',
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    post_record = posts(:published_post)

    assert_difference("XThread.count", 1) do
      post quick_compose_admin_x_threads_path, params: { post_id: post_record.id }, as: :json
    end

    assert_response :created
    json = JSON.parse(response.body)
    assert json["thread"].present?
    assert_equal 1, json["thread"]["tweets"].length
    assert_includes json["thread"]["tweets"][0]["text"], "Breaking: test tweet"
    assert_equal "generated", json["thread"]["generation_status"]
  end

  test "quick_compose sets auto_approve_post for draft posts" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '{"tweet_text": "Draft post tweet", "strategy": "custom"}',
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    draft_post = posts(:draft_post)
    post quick_compose_admin_x_threads_path, params: { post_id: draft_post.id }, as: :json

    assert_response :created
    thread = XThread.last
    assert thread.auto_approve_post, "auto_approve_post should be true for draft posts"
  end

  test "quick_compose does not set auto_approve for published posts" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '{"tweet_text": "Published post tweet", "strategy": "custom"}',
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    published_post = posts(:published_post)
    post quick_compose_admin_x_threads_path, params: { post_id: published_post.id }, as: :json

    assert_response :created
    thread = XThread.last
    assert_not thread.auto_approve_post, "auto_approve_post should be false for published posts"
  end

  test "quick_compose returns 422 on LLM failure" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API timeout"))

    post quick_compose_admin_x_threads_path, params: { post_id: posts(:published_post).id }, as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert_includes json["error"], "Could not generate tweet"
  end

  test "quick_compose returns 404 for missing post" do
    post quick_compose_admin_x_threads_path, params: { post_id: 999999 }, as: :json

    assert_response :not_found
    json = JSON.parse(response.body)
    assert_equal "Post not found", json["error"]
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[CookieNames.session] = Current.session.id
      cookies[CookieNames.session.to_s] = cookie_jar[CookieNames.session]
    end
  end

  def sign_out
    Current.session&.destroy!
    cookies.delete("session_id")
  end
end
