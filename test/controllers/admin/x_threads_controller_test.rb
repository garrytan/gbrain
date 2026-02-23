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

  test "create with post_id" do
    post = posts(:published_post)

    assert_enqueued_with(job: XThreadDesignJob) do
      post admin_x_threads_path(post_id: post.id, format: :json)
    end

    assert_response :created
    json = JSON.parse(response.body)
    assert_equal "draft", json["thread"]["status"]
    assert_equal "generating", json["thread"]["generation_status"],
      "generation_status must be 'generating' in response so React starts polling"
  end

  test "create with direction stores it on thread" do
    post_record = posts(:published_post)

    assert_enqueued_with(job: XThreadDesignJob) do
      post admin_x_threads_path(post_id: post_record.id, direction: "focus on the housing data", format: :json)
    end

    assert_response :created
    thread = XThread.last
    assert_equal "focus on the housing data", thread.direction
  end

  test "create with empty direction works" do
    post_record = posts(:published_post)

    assert_enqueued_with(job: XThreadDesignJob) do
      post admin_x_threads_path(post_id: post_record.id, direction: "", format: :json)
    end

    assert_response :created
    thread = XThread.last
    assert thread.direction.blank?
  end

  test "create via HTML redirects to thread" do
    post_record = posts(:published_post)

    assert_enqueued_with(job: XThreadDesignJob) do
      post admin_x_threads_path(post_id: post_record.id)
    end

    thread = XThread.last
    assert_redirected_to admin_x_thread_path(thread)
  end

  test "create returns 404 for missing post" do
    post admin_x_threads_path(post_id: 999999, format: :json)
    assert_response :not_found
  end

  # Regression: controller must set generation_status BEFORE returning response,
  # not rely on the background job to set it. Otherwise React never starts polling.
  test "create sets generation_status=generating in DB before job runs" do
    post_record = posts(:published_post)

    assert_enqueued_with(job: XThreadDesignJob) do
      post admin_x_threads_path(post_id: post_record.id, format: :json)
    end

    thread = XThread.last
    assert_equal "generating", thread.generation_status,
      "DB must have generation_status='generating' before job runs, otherwise React polling never starts"
  end

  test "create via HTML sets generation_status=generating so React polls on page load" do
    post_record = posts(:published_post)

    assert_enqueued_with(job: XThreadDesignJob) do
      post admin_x_threads_path(post_id: post_record.id)
    end

    thread = XThread.last
    assert_equal "generating", thread.generation_status,
      "HTML redirect path must also set generating — React component loads and needs to see it"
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

  # Known gap: model raises ArgumentError but controller has no rescue,
  # so this returns 500 instead of a clean 422. See TODOS.md P2.
  test "schedule rejects past time" do
    assert_raises(ArgumentError) do
      post schedule_admin_x_thread_path(@thread, format: :json),
        params: { scheduled_at: 1.hour.ago.iso8601 }
    end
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

  # BUG: post_url path calls Post.find_by_permaslug which doesn't exist
  # (should be Post.find_by_slug). This test documents the NoMethodError.
  # See TODOS.md for the fix.
  test "create with post_url crashes due to find_by_permaslug bug" do
    post_record = posts(:published_post)

    assert_raises(NoMethodError) do
      post admin_x_threads_path(post_url: "/posts/#{post_record.slug}", format: :json)
    end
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

  # BUG: upload_media controller passes content_type: to ContentMedia.create!
  # but ContentMedia doesn't have a content_type column (it uses Active Storage).
  # This test documents the crash. See TODOS.md for the fix.
  test "upload_media crashes due to content_type attribute bug" do
    file = fixture_file_upload("test/fixtures/files/test_image.png", "image/png")

    assert_raises(ActiveModel::UnknownAttributeError) do
      post upload_media_admin_x_thread_path(@thread, format: :json),
        params: { file: file }
    end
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

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[:session_id] = Current.session.id
      cookies["session_id"] = cookie_jar[:session_id]
    end
  end

  def sign_out
    Current.session&.destroy!
    cookies.delete("session_id")
  end
end
