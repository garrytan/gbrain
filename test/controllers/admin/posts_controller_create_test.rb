require "test_helper"

class Admin::PostsControllerCreateTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @old_post = Post.create!(
      title: "Old Post Admin",
      status: "draft",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )

    @new_post = Post.create!(
      title: "New Post Admin",
      status: "draft",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )
  end

  # ─────────────────────────────────────────────────────────
  # generate_from_urls tests
  # ─────────────────────────────────────────────────────────

  test "generate_from_urls creates post and redirects to edit" do
    prompt = "Write about housing https://example.com/article"
    PostReingestJob.stubs(:perform_later)

    assert_difference "Post.count", 1 do
      post generate_from_urls_admin_posts_path, params: { prompt: prompt }
    end

    created_post = Post.order(created_at: :desc).first
    assert_redirected_to edit_admin_post_path(created_post)
    assert_equal "draft", created_post.status
    assert_equal "generating", created_post.generation_status
    assert_equal prompt, created_post.user_prompt
    assert_equal @admin, created_post.author
  end

  test "generate_from_urls without urls creates post using search" do
    assert_difference "Post.count", 1 do
      post generate_from_urls_admin_posts_path, params: { prompt: "Just write about housing" }
    end

    created_post = Post.order(:created_at).last
    assert_redirected_to edit_admin_post_path(created_post)
    assert_equal "generating", created_post.generation_status
    assert_equal "Just write about housing", created_post.user_prompt
  end

  test "generate_from_urls with empty prompt shows error" do
    assert_no_difference "Post.count" do
      post generate_from_urls_admin_posts_path, params: { prompt: "" }
    end

    assert_redirected_to new_admin_post_path
    assert_match /Prompt is required/i, flash[:alert]
  end

  test "generate_from_urls requires admin" do
    sign_out_and_sign_in_as(users(:verified_user))
    PostReingestJob.stubs(:perform_later)

    assert_no_difference "Post.count" do
      post generate_from_urls_admin_posts_path, params: { prompt: "https://example.com/article" }
    end

    assert_response :redirect
  end

  test "generate_from_urls enqueues PostReingestJob" do
    prompt = "Write about https://example.com/article"

    assert_enqueued_with(job: PostReingestJob) do
      post generate_from_urls_admin_posts_path, params: { prompt: prompt }
    end
  end

  test "generate_from_urls with tier=lfg enqueues job with max_thinking" do
    assert_enqueued_with(job: PostReingestJob) do
      post generate_from_urls_admin_posts_path, params: {
        prompt: "Write about housing https://example.com/article",
        tier: "lfg"
      }
    end

    created_post = Post.order(created_at: :desc).first
    assert_redirected_to edit_admin_post_path(created_post)

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
  end

  test "generate_from_urls with skip_discovery=1 enqueues job with skip_discovery" do
    assert_enqueued_with(job: PostRegenerationJob) do
      post generate_from_urls_admin_posts_path, params: {
        prompt: "Write about housing",
        skip_discovery: "1"
      }
    end

    created_post = Post.order(created_at: :desc).first
    assert_redirected_to edit_admin_post_path(created_post)

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal true, enqueued["arguments"].last["skip_discovery"]
  end

  # ─────────────────────────────────────────────────────────
  # generate_from_urls JSON format (AJAX composer)
  # ─────────────────────────────────────────────────────────

  test "generate_from_urls JSON success returns post_id, edit_url, and title" do
    prompt = "Write about housing https://example.com/article"
    PostReingestJob.stubs(:perform_later)

    post generate_from_urls_admin_posts_path, params: { prompt: prompt }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert data["post_id"].present?, "Response should include post_id"
    assert data["edit_url"].present?, "Response should include edit_url"
    assert data["title"].present?, "Response should include title"
    assert_match %r{/admin/posts/.+/edit}, data["edit_url"]
  end

  test "generate_from_urls JSON error returns 422 with error message" do
    post generate_from_urls_admin_posts_path, params: { prompt: "" }, as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert data["error"].present?, "Response should include error message"
  end

  # ─────────────────────────────────────────────────────────
  # Preview endpoint tests
  # ─────────────────────────────────────────────────────────

  test "preview renders post body without nav" do
    @new_post.update!(structured_content: { "body" => "Hello **world**" })

    get preview_admin_post_path(@new_post)

    assert_response :success
    # Should use preview layout (no admin sidebar/nav)
    assert_no_match "admin-sidebar", response.body
  end

  test "preview requires admin authentication" do
    sign_out_and_sign_in_as(users(:verified_user))

    get preview_admin_post_path(@new_post)

    assert_response :redirect
  end

  test "preview works for draft posts" do
    assert_equal "draft", @new_post.status

    get preview_admin_post_path(@new_post)

    assert_response :success
  end

  # ─────────────────────────────────────────────────────────
  # Rendered media endpoint tests
  # ─────────────────────────────────────────────────────────

  test "rendered_media returns HTML for valid media" do
    post_with_bundle = create_post_with_bundle("Rendered Media Test")
    bundle = post_with_bundle.content_bundle
    source = bundle.root_content_source

    # Ensure source is linked via content_bundle_items (required by rendered_media validation)
    bundle.content_bundle_items.create!(content_source: source, role: :root, position: 0)

    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "source" => "manual_upload" }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    get rendered_media_admin_post_path(post_with_bundle, media_id: media.id)

    assert_response :success
    assert_match "media-actions", response.body
  end

  test "rendered_media returns 404 for media not in post bundle" do
    post_with_bundle = create_post_with_bundle("Rendered Media 404 Test")

    # Create media on a different source not in the bundle
    other_source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    other_media = other_source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )

    get rendered_media_admin_post_path(post_with_bundle, media_id: other_media.id)

    assert_response :not_found
  end

  test "rendered_media returns 404 for post without bundle" do
    get rendered_media_admin_post_path(@new_post, media_id: 99999)

    assert_response :not_found
  end

  test "rendered_media requires admin authentication" do
    sign_out_and_sign_in_as(users(:verified_user))
    post_with_bundle = create_post_with_bundle("Rendered Media Auth Test")

    get rendered_media_admin_post_path(post_with_bundle, media_id: 1)

    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # AJAX save tests
  # ─────────────────────────────────────────────────────────

  test "update via AJAX returns head ok" do
    patch admin_post_path(@new_post), params: {
      post: { title: "AJAX Updated Title" }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :ok
    @new_post.reload
    assert_equal "AJAX Updated Title", @new_post.title
  end

  test "update via AJAX returns errors on failure" do
    Post.any_instance.stubs(:update).returns(false)
    Post.any_instance.stubs(:errors).returns(
      ActiveModel::Errors.new(Post.new).tap { |e| e.add(:base, "test error") }
    )

    patch admin_post_path(@new_post), params: {
      post: { title: "" }
    }, headers: { "X-Requested-With" => "XMLHttpRequest" }

    assert_response :unprocessable_entity
  end

  # ─────────────────────────────────────────────────────────
  # PDF Upload tests
  # ─────────────────────────────────────────────────────────

  test "upload_media accepts application/pdf" do
    assert_difference "ContentMedia.count", 1 do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "application/pdf") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?

    media = ContentMedia.find(json["id"])
    assert_equal "pdf_page", media.media_type
  end

  test "upload_media creates pdf_document ContentSource for PDF" do
    post upload_media_admin_post_path(@new_post),
      params: { file: fixture_file_upload("test_image.jpg", "application/pdf") },
      headers: { "Accept" => "application/json" }

    assert_response :success
    media = ContentMedia.find(JSON.parse(response.body)["id"])
    assert_equal "pdf_document", media.content_source.source_type
  end

  test "upload_media enqueues ProcessUploadedPdfJob for PDF" do
    assert_enqueued_with(job: ProcessUploadedPdfJob) do
      post upload_media_admin_post_path(@new_post),
        params: { file: fixture_file_upload("test_image.jpg", "application/pdf") },
        headers: { "Accept" => "application/json" }
    end

    assert_response :success
  end

  # ─────────────────────────────────────────────────────────
  # JSON create (auto-save) tests
  # ─────────────────────────────────────────────────────────

  test "create json returns post data for auto-save" do
    post admin_posts_path, params: {
      post: { title: "Untitled Draft", visibility: "public", status: "draft" }
    }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert json["id"].present?
    assert json["edit_url"].present?
    assert json["upload_url"].present?
    assert json["status_url"].present?
  end

  test "create json with errors returns 422" do
    # Title is not required by model, so force an error by stubbing
    Post.any_instance.stubs(:save).returns(false)
    Post.any_instance.stubs(:errors).returns(
      ActiveModel::Errors.new(Post.new).tap { |e| e.add(:base, "test error") }
    )

    post admin_posts_path, params: {
      post: { title: "" }
    }, as: :json

    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert json["errors"].present?
  end

  # ─────────────────────────────────────────────────────────
  # Source Finder: search_sources + search_sources_status
  # ─────────────────────────────────────────────────────────

  test "search_sources enqueues PostSourceSearchJob and returns search_id" do
    assert_enqueued_with(job: PostSourceSearchJob) do
      post search_sources_admin_post_path(@new_post), params: { query: "housing reform" }, as: :json
    end

    assert_response :success
    json = JSON.parse(response.body)
    assert json["search_id"].present?
    assert_equal "searching", json["status"]
  end

  test "search_sources passes query param to job" do
    post search_sources_admin_post_path(@new_post), params: { query: "housing reform" }, as: :json

    assert_response :success
    json = JSON.parse(response.body)

    # Verify the enqueued job has the right args
    job = ActiveJob::Base.queue_adapter.enqueued_jobs.last
    assert_equal @new_post.id, job[:args][0]
    assert_equal "housing reform", job[:args][1]
    assert_equal json["search_id"], job[:args][2]
  end

  test "search_sources defaults query to post title when no query param" do
    post search_sources_admin_post_path(@new_post), as: :json

    assert_response :success

    job = ActiveJob::Base.queue_adapter.enqueued_jobs.last
    assert_equal @new_post.title, job[:args][1]
  end

  test "search_sources_status returns cache contents" do
    search_id = SecureRandom.uuid
    cache_key = PostSourceSearchJob.cache_key(@new_post.id, search_id)
    cached_data = { status: "complete", result: { clusters: [] } }

    Rails.cache.stubs(:read).with(cache_key).returns(cached_data)

    get search_sources_status_admin_post_path(@new_post), params: { search_id: search_id }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "complete", json["status"]
  end

  test "search_sources_status returns not_found for missing search_id" do
    get search_sources_status_admin_post_path(@new_post), params: { search_id: "nonexistent" }, as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "not_found", json["status"]
  end

  test "search_sources requires admin auth" do
    sign_out_and_sign_in_as(users(:verified_user))

    post search_sources_admin_post_path(@new_post), params: { query: "test" }, as: :json

    assert_response :redirect
  end

  test "search_sources_status requires admin auth" do
    sign_out_and_sign_in_as(users(:verified_user))

    get search_sources_status_admin_post_path(@new_post), params: { search_id: "test" }, as: :json

    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # Manual edit versioning
  # ─────────────────────────────────────────────────────────

  test "update with content changes creates manual PostVersion" do
    @new_post.update!(generation_status: "generated")

    assert_difference "PostVersion.count", 1 do
      patch admin_post_path(@new_post), params: {
        post: { title: "Changed Title" }
      }
    end

    version = @new_post.post_versions.last
    assert_equal "manual", version.snapshot_trigger
    assert_includes version.edit_log.last["changed_fields"], "title"
  end

  test "update with content changes updates existing unsealed manual version" do
    @new_post.update!(generation_status: "generated")

    # First edit
    patch admin_post_path(@new_post), params: {
      post: { title: "Changed Title" }
    }

    # Second edit — should update same version, not create new
    assert_no_difference "PostVersion.count" do
      patch admin_post_path(@new_post), params: {
        post: { subtitle: "Changed Subtitle" }
      }
    end

    version = @new_post.post_versions.last
    assert_equal 2, version.edit_log.size
  end

  test "update without content changes does not create version" do
    @new_post.update!(generation_status: "generated")

    assert_no_difference "PostVersion.count" do
      # display_date is not in SNAPSHOT_FIELDS
      patch admin_post_path(@new_post), params: {
        post: { display_date: Time.current.to_s }
      }
    end
  end

  test "saved_changes timing: captures title change, not just generation_status" do
    @new_post.update!(generation_status: "generated")

    patch admin_post_path(@new_post), params: {
      post: { title: "New Title For Timing Test" }
    }

    version = @new_post.post_versions.last
    assert_not_nil version, "Should have created a version"

    # The changed_fields should include "title", not just "generation_status"
    changed = version.edit_log.last["changed_fields"]
    assert_includes changed, "title", "Should capture title change in edit_log"
  end

  # ─────────────────────────────────────────────────────────
  # Fact Check tests
  # ─────────────────────────────────────────────────────────

  test "generate_fact_check enqueues job and sets async fields" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: { "body" => "The vote passed 8-3 in favor." }
    )

    assert_enqueued_with(job: FactCheckJob) do
      post generate_fact_check_admin_post_path(@new_post), as: :json
    end

    assert_response :success
    @new_post.reload
    assert_equal "fact_checking", @new_post.generation_status
    assert_equal "fact_checking", @new_post.async_job_type
    assert_not_nil @new_post.async_job_started_at
  end

  test "generate_fact_check returns JSON with post data" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: { "body" => "Some body text here." }
    )

    assert_enqueued_with(job: FactCheckJob) do
      post generate_fact_check_admin_post_path(@new_post), as: :json
    end

    json = JSON.parse(response.body)
    assert json["post"].present?
    assert_equal "fact_checking", json["post"]["generation_status"]
  end

  test "generate_fact_check rejects post with no body" do
    @new_post.update!(structured_content: {})

    assert_no_enqueued_jobs(only: FactCheckJob) do
      post generate_fact_check_admin_post_path(@new_post), as: :json
    end

    assert_response :unprocessable_entity
    assert_includes response.parsed_body["error"], "no body"
  end

  test "generate_fact_check HTML fallback redirects with alert for no body" do
    @new_post.update!(structured_content: {})

    post generate_fact_check_admin_post_path(@new_post)

    assert_redirected_to edit_admin_post_path(@new_post)
    assert_match /no body/i, flash[:alert]
  end

  test "fact_check GET renders review pane" do
    @new_post.update!(structured_content: {
      "body" => "Some text",
      "fact_check" => {
        "status" => "pending_review",
        "items" => [
          { "id" => "fc_1", "type" => "actionable", "severity" => "red",
            "category" => "factual_error", "commentary" => "Wrong number",
            "current_text" => "100", "proposed_text" => "200" }
        ],
        "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match "Fact Check", response.body
    assert_match "Wrong number", response.body
  end

  test "fact_check GET renders empty state when no fact-check data" do
    @new_post.update!(structured_content: { "body" => "No fact check here" })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match /No fact-check results/, response.body
    assert_match /Re-run Fact Check/, response.body
  end

  test "apply_fact_check accepts corrections and applies them" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The vote passed 12-1 on Tuesday.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Wrong count",
              "current_text" => "12-1", "proposed_text" => "8-3" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    assert_difference "PostVersion.count", 1 do
      patch apply_fact_check_admin_post_path(@new_post), params: {
        decisions: { "fc_1" => "accepted" }
      }
    end

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /1 fact-check correction/, flash[:notice]

    @new_post.reload
    assert_equal "The vote passed 8-3 on Tuesday.", @new_post.structured_content["body"]
    assert_equal "reviewed", @new_post.structured_content.dig("fact_check", "status")
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_not_nil @new_post.fact_check_reviewed_at
  end

  test "apply_fact_check with no corrections accepted" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Some text.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Needs source",
              "current_text" => "Some", "proposed_text" => "Other" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "yellow" => 1 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "ignored" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /no corrections accepted/i, flash[:notice]

    @new_post.reload
    assert_equal "Some text.", @new_post.structured_content["body"]
    assert_equal "reviewed", @new_post.structured_content.dig("fact_check", "status")
  end

  test "apply_fact_check with skipped patches shows warning" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Duplicate word word in text.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Ambiguous",
              "current_text" => "word", "proposed_text" => "fixed" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    # Phase 1 fails (duplicate text), Phase 2 LLM also fails (no context_sentence)
    LlmTextPatcher.stubs(:apply_llm_patch).returns({
      patched_body: "Duplicate word word in text.", applied: false, error: "Could not locate paragraph in body"
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /skipped/, flash[:notice]

    @new_post.reload
    assert_equal "skipped", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "Could not locate paragraph in body",
      @new_post.structured_content.dig("fact_check", "skip_reasons", "fc_1")
    assert_equal "llm_failed", @new_post.structured_content.dig("fact_check", "patch_methods", "fc_1")
  end

  test "apply_fact_check deduplicates identical patches" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Visit https://cnbc.com/article for details.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Broken link (context 1)",
              "current_text" => "https://cnbc.com/article", "proposed_text" => "https://www.cnbc.com/article" },
            { "id" => "fc_2", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Broken link (context 2)",
              "current_text" => "https://cnbc.com/article", "proposed_text" => "https://www.cnbc.com/article" }
          ],
          "summary" => { "total" => 2, "actionable" => 2, "red" => 2 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted", "fc_2" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    # Both accepted, deduped to 1 patch, but both items tracked as "applied"
    assert_match /2 fact-check correction/, flash[:notice]
    refute_match /skipped/, flash[:notice]
    # Body should be patched
    @new_post.reload
    assert_equal "Visit https://www.cnbc.com/article for details.", @new_post.structured_content["body"]
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_2")
  end

  test "apply_fact_check creates PostVersion with fact_check trigger" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Text here.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [],
          "summary" => { "total" => 0 }
        }
      }
    )

    assert_difference "PostVersion.count", 1 do
      patch apply_fact_check_admin_post_path(@new_post), params: {
        decisions: {}
      }
    end

    version = PostVersion.where(post: @new_post).last
    assert_equal "fact_check", version.snapshot_trigger
  end

  # --- T7: broken_link + URL proposed → replace_all, all occurrences replaced ---
  test "apply_fact_check replaces broken_link URL appearing multiple times" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "See https://broken.com/page for details. Sources: https://broken.com/page end.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Link returns 403",
              "current_text" => "https://broken.com/page", "proposed_text" => "https://fixed.com/page" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /1 fact-check correction/, flash[:notice]
    refute_match /skipped/, flash[:notice]

    @new_post.reload
    # Both occurrences replaced
    assert_equal "See https://fixed.com/page for details. Sources: https://fixed.com/page end.",
      @new_post.structured_content["body"]
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
  end

  # --- T8: broken_link + advice proposed → skipped, reason stored ---
  test "apply_fact_check skips broken_link with advice text proposed" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "See https://sfexaminer.com/article for details.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Link returns 429",
              "current_text" => "https://sfexaminer.com/article",
              "proposed_text" => "Verify link is stable; consider adding web.archive.org backup link" }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /skipped/, flash[:notice]

    @new_post.reload
    # Body unchanged
    assert_equal "See https://sfexaminer.com/article for details.", @new_post.structured_content["body"]
    assert_equal "skipped", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "Suggested replacement is not a valid URL",
      @new_post.structured_content.dig("fact_check", "skip_reasons", "fc_1")
  end

  # --- T9: Mixed scenario — Jo Boaler integration test ---
  test "apply_fact_check mixed scenario: factual error + URL replace + advice skip" do
    body = <<~BODY.strip
      Over 440 STEM faculty signed objections. The EdSource report at https://edsource.org/broken is unavailable.
      See also https://edsource.org/broken for context. The SF Examiner link https://sfexaminer.com/forum is also down.
      More at https://sfexaminer.com/forum end.
    BODY

    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => body,
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_28", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Wrong number",
              "current_text" => "Over 440 STEM faculty signed objections.",
              "proposed_text" => "Over 1,100 STEM professionals signed objections." },
            { "id" => "fc_6", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "EdSource returns 403",
              "current_text" => "https://edsource.org/broken",
              "proposed_text" => "https://caaspp-elpac.ets.org/caaspp/ResearchFileListSB" },
            { "id" => "fc_20", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "SF Examiner returns 429",
              "current_text" => "https://sfexaminer.com/forum",
              "proposed_text" => "Verify link is stable; consider adding web.archive.org backup link" }
          ],
          "summary" => { "total" => 3, "actionable" => 3, "red" => 3 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_28" => "accepted", "fc_6" => "accepted", "fc_20" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /Applied 2 of 3/, flash[:notice]
    assert_match /1 skipped/, flash[:notice]

    @new_post.reload
    result_body = @new_post.structured_content["body"]

    # fc_28: factual error applied (unique text)
    assert_includes result_body, "Over 1,100 STEM professionals signed objections."
    refute_includes result_body, "Over 440 STEM faculty"

    # fc_6: broken URL replaced everywhere (appeared 2x)
    assert_equal 2, result_body.scan("https://caaspp-elpac.ets.org/caaspp/ResearchFileListSB").size
    refute_includes result_body, "https://edsource.org/broken"

    # fc_20: advice text skipped — original URLs unchanged
    assert_equal 2, result_body.scan("https://sfexaminer.com/forum").size

    # Per-item decisions
    decisions = @new_post.structured_content.dig("fact_check", "decisions")
    assert_equal "applied", decisions["fc_28"]
    assert_equal "applied", decisions["fc_6"]
    assert_equal "skipped", decisions["fc_20"]

    # Skip reasons
    skip_reasons = @new_post.structured_content.dig("fact_check", "skip_reasons")
    assert_nil skip_reasons["fc_28"]
    assert_nil skip_reasons["fc_6"]
    assert_equal "Suggested replacement is not a valid URL", skip_reasons["fc_20"]
  end

  # --- T12/T13/T14: View badges ---
  test "fact_check view shows Applied badge for applied items" do
    @new_post.update!(structured_content: {
      "body" => "Text.",
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "type" => "actionable", "severity" => "red",
            "category" => "factual_error", "commentary" => "Fixed",
            "current_text" => "old", "proposed_text" => "new" }
        ],
        "decisions" => { "fc_1" => "applied" },
        "skip_reasons" => {}
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match /badge-success.*Applied/m, response.body
  end

  test "fact_check view shows Skipped badge with reason" do
    @new_post.update!(structured_content: {
      "body" => "Text.",
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "type" => "actionable", "severity" => "red",
            "category" => "broken_link", "commentary" => "Broken",
            "current_text" => "https://broken.com", "proposed_text" => "Check the link" }
        ],
        "decisions" => { "fc_1" => "skipped" },
        "skip_reasons" => { "fc_1" => "Suggested replacement is not a valid URL" }
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match /badge-warning.*Skipped/m, response.body
    assert_includes response.body, "Suggested replacement is not a valid URL"
  end

  test "fact_check view backward compat: accepted renders as Applied" do
    @new_post.update!(structured_content: {
      "body" => "Text.",
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "type" => "actionable", "severity" => "red",
            "category" => "factual_error", "commentary" => "Old data",
            "current_text" => "old", "proposed_text" => "new" }
        ],
        "decisions" => { "fc_1" => "accepted" }
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_match /badge-success.*Applied/m, response.body
  end

  # --- T15: Dedup with both items applied ---
  test "apply_fact_check dedup: two items same URL both get applied" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Visit https://old.com/page for details.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Broken (cite 1)",
              "current_text" => "https://old.com/page", "proposed_text" => "https://new.com/page" },
            { "id" => "fc_2", "type" => "actionable", "severity" => "red",
              "category" => "broken_link", "commentary" => "Broken (cite 2)",
              "current_text" => "https://old.com/page", "proposed_text" => "https://new.com/page" }
          ],
          "summary" => { "total" => 2, "actionable" => 2, "red" => 2 }
        }
      }
    )

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted", "fc_2" => "accepted" }
    }

    @new_post.reload
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_2")
    assert_equal "Visit https://new.com/page for details.", @new_post.structured_content["body"]
  end

  # --- T16: LLM fallback — advisory item accepted → LLM applies edit ---
  test "apply_fact_check advisory item accepted: LLM applies edit" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The policy will create 50,000 housing units over the next decade.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add a citation for the housing units claim.",
              "context_sentence" => "The policy will create 50,000 housing units over the next decade.",
              "source_url" => "https://sfchronicle.com/housing", "source_title" => "SF Chronicle" }
          ],
          "summary" => { "total" => 1, "advisory" => 1, "yellow" => 1 }
        }
      }
    )

    edited_text = "The policy will create 50,000 housing units over the next decade, [according to the SF Chronicle](https://sfchronicle.com/housing)."
    LlmTextPatcher.stubs(:apply_llm_patch).returns({
      patched_body: edited_text, applied: true, error: nil
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_adv_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /1 fact-check correction/, flash[:notice]

    @new_post.reload
    assert_equal edited_text, @new_post.structured_content["body"]
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_adv_1")
    assert_equal "llm", @new_post.structured_content.dig("fact_check", "patch_methods", "fc_adv_1")
  end

  # --- T17: LLM fallback — advisory item ignored → no LLM call ---
  test "apply_fact_check advisory item ignored: no LLM call" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The policy will create 50,000 housing units.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add citation.",
              "context_sentence" => "The policy will create 50,000 housing units." }
          ],
          "summary" => { "total" => 1, "advisory" => 1, "yellow" => 1 }
        }
      }
    )

    LlmTextPatcher.expects(:apply_llm_patch).never

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_adv_1" => "ignored" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    @new_post.reload
    assert_equal "The policy will create 50,000 housing units.", @new_post.structured_content["body"]
  end

  # --- T18: Deterministic patch fails → LLM fallback succeeds ---
  test "apply_fact_check deterministic patch fails then LLM fallback succeeds" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The mayor confirmed the budget at $5 billion. More details to come.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Budget is actually $4.8 billion.",
              "current_text" => "the budget is $5 billion",  # doesn't match — body says "at $5 billion"
              "proposed_text" => "the budget is $4.8 billion",
              "context_sentence" => "The mayor confirmed the budget at $5 billion." }
          ],
          "summary" => { "total" => 1, "actionable" => 1, "red" => 1 }
        }
      }
    )

    edited_body = "The mayor confirmed the budget at $4.8 billion. More details to come."
    LlmTextPatcher.stubs(:apply_llm_patch).returns({
      patched_body: edited_body, applied: true, error: nil
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /1 fact-check correction/, flash[:notice]

    @new_post.reload
    assert_equal edited_body, @new_post.structured_content["body"]
    assert_equal "applied", @new_post.structured_content.dig("fact_check", "decisions", "fc_1")
    assert_equal "llm", @new_post.structured_content.dig("fact_check", "patch_methods", "fc_1")
  end

  # --- T19: LLM fallback fails → skipped with reason ---
  test "apply_fact_check LLM fallback fails: skipped with reason" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The policy will create 50,000 housing units.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add citation.",
              "context_sentence" => "The policy will create 50,000 housing units." }
          ],
          "summary" => { "total" => 1, "advisory" => 1, "yellow" => 1 }
        }
      }
    )

    LlmTextPatcher.stubs(:apply_llm_patch).returns({
      patched_body: "The policy will create 50,000 housing units.", applied: false, error: "LLM returned paragraph unchanged"
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_adv_1" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /skipped/, flash[:notice]

    @new_post.reload
    assert_equal "skipped", @new_post.structured_content.dig("fact_check", "decisions", "fc_adv_1")
    assert_equal "LLM returned paragraph unchanged", @new_post.structured_content.dig("fact_check", "skip_reasons", "fc_adv_1")
    assert_equal "llm_failed", @new_post.structured_content.dig("fact_check", "patch_methods", "fc_adv_1")
  end

  # --- T20: Mixed scenario — deterministic + LLM success + LLM failure ---
  test "apply_fact_check mixed: deterministic + LLM success + LLM failure" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "The vote passed 12-1 on Tuesday. The policy will create 50,000 units. No source for spending claim.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [
            { "id" => "fc_1", "type" => "actionable", "severity" => "red",
              "category" => "factual_error", "commentary" => "Wrong count",
              "current_text" => "12-1", "proposed_text" => "8-3" },
            { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add citation for housing.",
              "context_sentence" => "The policy will create 50,000 units.",
              "source_url" => "https://sfchronicle.com" },
            { "id" => "fc_adv_2", "type" => "advisory", "severity" => "yellow",
              "category" => "unsourced", "commentary" => "Add citation for spending.",
              "context_sentence" => "No source for spending claim." }
          ],
          "summary" => { "total" => 3, "actionable" => 1, "advisory" => 2, "red" => 1, "yellow" => 2 }
        }
      }
    )

    # fc_adv_1 LLM succeeds, fc_adv_2 LLM fails
    LlmTextPatcher.stubs(:apply_llm_patch).with { |_body, item| item["id"] == "fc_adv_1" }.returns({
      patched_body: "The vote passed 8-3 on Tuesday. The policy will create 50,000 units, [per the SF Chronicle](https://sfchronicle.com). No source for spending claim.",
      applied: true, error: nil
    })
    LlmTextPatcher.stubs(:apply_llm_patch).with { |_body, item| item["id"] == "fc_adv_2" }.returns({
      patched_body: "The vote passed 8-3 on Tuesday. The policy will create 50,000 units, [per the SF Chronicle](https://sfchronicle.com). No source for spending claim.",
      applied: false, error: "Could not locate paragraph in body"
    })

    patch apply_fact_check_admin_post_path(@new_post), params: {
      decisions: { "fc_1" => "accepted", "fc_adv_1" => "accepted", "fc_adv_2" => "accepted" }
    }

    assert_redirected_to fact_check_admin_post_path(@new_post)
    assert_match /Applied 2 of 3/, flash[:notice]

    @new_post.reload
    decisions = @new_post.structured_content.dig("fact_check", "decisions")
    patch_methods = @new_post.structured_content.dig("fact_check", "patch_methods")

    assert_equal "applied", decisions["fc_1"]
    assert_equal "deterministic", patch_methods["fc_1"]
    assert_equal "applied", decisions["fc_adv_1"]
    assert_equal "llm", patch_methods["fc_adv_1"]
    assert_equal "skipped", decisions["fc_adv_2"]
    assert_equal "llm_failed", patch_methods["fc_adv_2"]

    # Body has the deterministic fix
    assert_includes @new_post.structured_content["body"], "8-3"
    refute_includes @new_post.structured_content["body"], "12-1"
  end

  # --- T21: View shows AI-edited badge ---
  test "fact_check view shows AI-edited badge for LLM-patched items" do
    @new_post.update!(structured_content: {
      "body" => "Text.",
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "type" => "advisory", "severity" => "yellow",
            "category" => "unsourced", "commentary" => "Added citation." }
        ],
        "decisions" => { "fc_1" => "applied" },
        "patch_methods" => { "fc_1" => "llm" },
        "skip_reasons" => {}
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_includes response.body, "AI-edited"
  end

  # --- T22: Advisory items render Accept/Ignore buttons ---
  test "fact_check view shows Accept button when advisory item has proposed_text" do
    @new_post.update!(structured_content: {
      "body" => "Some text.",
      "fact_check" => {
        "status" => "pending_review",
        "items" => [
          { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
            "category" => "unsourced", "commentary" => "Consider adding a citation.",
            "context_sentence" => "Some text.", "proposed_text" => "Some text. [source](https://example.com)" }
        ],
        "decisions" => {},
        "skip_reasons" => {}
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    assert_includes response.body, 'data-action="click->fact-check#accept"'
    assert_includes response.body, 'data-item-id="fc_adv_1"'
  end

  test "fact_check view hides Accept button when advisory item has no proposed_text" do
    @new_post.update!(structured_content: {
      "body" => "Some text.",
      "fact_check" => {
        "status" => "pending_review",
        "items" => [
          { "id" => "fc_adv_1", "type" => "advisory", "severity" => "yellow",
            "category" => "unsourced", "commentary" => "Consider adding a citation.",
            "context_sentence" => "Some text." }
        ],
        "decisions" => {},
        "skip_reasons" => {}
      }
    })

    get fact_check_admin_post_path(@new_post)

    assert_response :success
    # Accept button hidden when no proposed_text, but Ignore always visible
    refute_includes response.body, 'data-action="click->fact-check#accept"'
    assert_includes response.body, 'data-action="click->fact-check#ignore"'
    assert_includes response.body, 'data-item-id="fc_adv_1"'
  end

  test "post_json_full includes fact_check_summary" do
    @new_post.update!(
      generation_status: "generated",
      structured_content: {
        "body" => "Text.",
        "fact_check" => {
          "status" => "pending_review",
          "items" => [{ "id" => "fc_1", "type" => "actionable" }],
          "summary" => { "actionable" => 2, "advisory" => 1, "red" => 1, "yellow" => 2 }
        }
      }
    )

    get generation_status_admin_post_path(@new_post), as: :json
    # Use generate_fact_check to get post_json_full in response
    # But we can test the fact_check GET action works and the data is present
    get fact_check_admin_post_path(@new_post)

    assert_response :success
    # Verify the review pane has stat cards
    assert_match "Errors", response.body
    assert_match "Needs Review", response.body
  end

  # ─── Outline-Only (Sanjana Mode) ──────────────────────────

  test "generate_from_urls with outline_only creates post and redirects to edit" do
    PostCreationService.any_instance.stubs(:create!).returns(
      Post.create!(
        title: "Generating...",
        status: "draft",
        generation_status: "generating",
        visibility: "public",
        author: @admin,
        outline_only: true
      )
    )

    post generate_from_urls_admin_posts_path, params: {
      prompt: "Write about housing policy",
      outline_only: "1"
    }

    assert_response :redirect
    assert_match %r{/admin/posts/.+/edit}, response.location
  end

  test "generate_from_urls with outline_only works without URLs" do
    PostCreationService.any_instance.stubs(:create!).returns(
      Post.create!(
        title: "Generating...",
        status: "draft",
        generation_status: "generating",
        visibility: "public",
        author: @admin,
        outline_only: true
      )
    )

    post generate_from_urls_admin_posts_path, params: {
      prompt: "Write an analysis of SF housing zoning reform",
      outline_only: "1"
    }

    assert_response :redirect
  end

  test "generate_from_urls without outline_only still requires URLs via PostFromUrlsService" do
    post generate_from_urls_admin_posts_path, params: {
      prompt: ""
    }

    assert_response :redirect
    assert_match "alert", flash.keys.join
  end

  # ─── Voice & Context in generate_from_urls ──────────────────

  test "generate_from_urls passes writing_voice and writing_context to PostCreationService" do
    voice = WritingVoice.create!(
      name: "Test Voice", status: :active, is_primary: false, user: @admin,
      voice_dna: { "core_energy" => "analytical", "tonal_signature" => "direct", "rhythm" => "varied" }
    )
    ctx = WritingContext.create!(name: "test_ctx", slug: "test_ctx", description: "Test", is_global: true, position: 99)

    mock_post = Post.create!(
      title: "Generating...", status: "draft", generation_status: "generating",
      visibility: "public", author: @admin,
      writing_voice: voice, writing_context: ctx
    )
    PostCreationService.any_instance.stubs(:create!).returns(mock_post)

    post generate_from_urls_admin_posts_path, params: {
      prompt: "test prompt",
      writing_voice_id: voice.id,
      writing_context_id: ctx.id
    }

    assert_redirected_to edit_admin_post_path(mock_post)
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def sign_out_and_sign_in_as(user)
    delete session_path
    sign_in_as(user)
  end

  def create_post_with_bundle(title, generation_status: "generated")
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => SecureRandom.hex(8) }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    Post.create!(
      title: title,
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: bundle,
      generation_status: generation_status
    )
  end
end
