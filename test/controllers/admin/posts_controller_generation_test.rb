require "test_helper"

class Admin::PostsControllerGenerationTest < ActionDispatch::IntegrationTest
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
  # Tier dropdown (Quick / LFG / MEGA ULTRA LFG)
  # ─────────────────────────────────────────────────────────

  test "regenerate with tier=quick enqueues job with max_thinking" do
    post_with_bundle = create_post_with_bundle("Regen Quick", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "quick" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
  end

  test "regenerate with tier=lfg enqueues job with max_thinking" do
    post_with_bundle = create_post_with_bundle("Regen LFG", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "lfg" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
  end

  test "regenerate with tier=mega enqueues job with synthesis" do
    post_with_bundle = create_post_with_bundle("Regen MEGA", generation_status: "generated")
    # Need at least 1 version for MEGA
    PostVersion.create!(
      post: post_with_bundle, version_number: 1,
      snapshot_trigger: "regeneration",
      content_snapshot: { "title" => "v1", "structured_content" => { "body" => "test" } }
    )

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal true, enqueued["arguments"].last["synthesis"]
    post_with_bundle.reload
    assert_equal "regenerating_mega", post_with_bundle.async_job_type
  end

  test "regenerate with tier=lfg_mega enqueues chained job" do
    post_with_bundle = create_post_with_bundle("Regen LFG MEGA", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "lfg_mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
    # ActiveJob serializes symbols: { "_aj_serialized" => "...SymbolSerializer", "value" => "mega" }
    chain_next = enqueued["arguments"].last["chain_next"]
    assert_equal "mega", chain_next.is_a?(Hash) ? chain_next["value"] : chain_next
    post_with_bundle.reload
    assert_equal "lfg_mega_regen_a", post_with_bundle.async_job_type
  end

  test "regenerate with tier=lfg_mega skips version validation" do
    post_with_bundle = create_post_with_bundle("Regen LFG MEGA No Versions", generation_status: "generated")
    # No versions — this should still work (LFG creates the version MEGA needs)

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "lfg_mega" },
        as: :json
    end

    assert_response :success
  end

  test "regenerate with tier=mega fails when no versions exist" do
    post_with_bundle = create_post_with_bundle("Regen MEGA No Versions", generation_status: "generated")

    assert_no_enqueued_jobs(only: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    assert_response :unprocessable_entity
    assert_includes response.parsed_body["error"], "Need at least 1 past version"
  end

  test "regenerate with tier=mega works with multiple versions" do
    post_with_bundle = create_post_with_bundle("Regen MEGA Multi", generation_status: "generated")
    # Simulate a post that already went through LFG→MEGA: 2 versions exist
    PostVersion.create!(
      post: post_with_bundle, version_number: 1,
      snapshot_trigger: "regeneration",
      content_snapshot: { "title" => "v1 (LFG)", "structured_content" => { "body" => "first LFG pass" } }
    )
    PostVersion.create!(
      post: post_with_bundle, version_number: 2,
      snapshot_trigger: "regeneration",
      content_snapshot: { "title" => "v2 (LFG)", "structured_content" => { "body" => "second LFG pass" } }
    )

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal true, enqueued["arguments"].last["synthesis"]
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    post_with_bundle.reload
    assert_equal "regenerating_mega", post_with_bundle.async_job_type
  end

  test "regenerate defaults to lfg when no tier param" do
    post_with_bundle = create_post_with_bundle("Regen Default", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle), as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
  end

  test "reingest with tier=lfg enqueues job with max_thinking" do
    post_with_bundle = create_post_with_bundle("Reingest LFG", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { tier: "lfg" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
  end

  test "reingest with tier=mega enqueues job with synthesis" do
    post_with_bundle = create_post_with_bundle("Reingest MEGA", generation_status: "generated")
    PostVersion.create!(
      post: post_with_bundle, version_number: 1,
      snapshot_trigger: "regeneration",
      content_snapshot: { "title" => "v1", "structured_content" => { "body" => "test" } }
    )

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal true, enqueued["arguments"].last["synthesis"]
    post_with_bundle.reload
    assert_equal "reingesting_mega", post_with_bundle.async_job_type
  end

  test "reingest with tier=lfg_mega enqueues chained job" do
    post_with_bundle = create_post_with_bundle("Reingest LFG MEGA", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { tier: "lfg_mega" },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal "max_thinking", enqueued["arguments"].last["thinking_mode"]
    assert_equal false, enqueued["arguments"].last["synthesis"]
    chain_next = enqueued["arguments"].last["chain_next"]
    assert_equal "mega", chain_next.is_a?(Hash) ? chain_next["value"] : chain_next
    post_with_bundle.reload
    assert_equal "lfg_mega_reingest_a", post_with_bundle.async_job_type
  end

  test "reingest with tier=mega fails when no versions exist" do
    post_with_bundle = create_post_with_bundle("Reingest MEGA No Versions", generation_status: "generated")

    assert_no_enqueued_jobs(only: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { tier: "mega" },
        as: :json
    end

    assert_response :unprocessable_entity
    assert_includes response.parsed_body["error"], "Need at least 1 past version"
  end

  # ─────────────────────────────────────────────────────────
  # Skip discovery
  # ─────────────────────────────────────────────────────────

  test "regenerate passes skip_discovery=true to job" do
    post_with_bundle = create_post_with_bundle("Regen Skip", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle),
        params: { skip_discovery: true },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal true, enqueued["arguments"].last["skip_discovery"]
  end

  test "reingest passes skip_discovery=true to job" do
    post_with_bundle = create_post_with_bundle("Reingest Skip", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle),
        params: { skip_discovery: true },
        as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostReingestJob" }
    assert_equal true, enqueued["arguments"].last["skip_discovery"]
  end

  test "regenerate defaults skip_discovery to false when not provided" do
    post_with_bundle = create_post_with_bundle("Regen No Skip", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle), as: :json
    end

    enqueued = queue_adapter.enqueued_jobs.find { |j| j["job_class"] == "PostRegenerationJob" }
    assert_equal false, enqueued["arguments"].last["skip_discovery"]
  end

  # ─────────────────────────────────────────────────────────
  # generation_status endpoint tests
  # ─────────────────────────────────────────────────────────

  test "generation_status returns JSON with generating status" do
    @new_post.update!(generation_status: "generating")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generating", json["status"]
    assert json["updated_at"].present?
  end

  test "generation_status returns JSON with generated status" do
    @new_post.update!(generation_status: "generated")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generated", json["status"]
  end

  test "generation_status returns JSON with failed status" do
    @new_post.update!(generation_status: "failed")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "failed", json["status"]
  end

  test "generation_status returns JSON with reingesting status" do
    @new_post.update!(generation_status: "reingesting")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "reingesting", json["status"]
  end

  test "generation_status returns async_job_started_at when set" do
    started_at = 2.minutes.ago
    @new_post.update!(
      generation_status: "reingesting",
      async_job_type: "reingesting",
      async_job_started_at: started_at
    )

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "reingesting", json["status"]
    assert json["async_job_started_at"].present?
  end

  test "generation_status returns step info for reingest steps" do
    @new_post.update!(generation_status: "step_2_discovery", async_job_type: "reingesting")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    step = json["step"]
    assert_not_nil step
    assert_equal 2, step["number"]
    assert_equal 6, step["total"]
    assert_equal "Discovering content", step["label"]
  end

  test "generation_status returns step info for all reingest statuses" do
    expected = {
      "step_1_urls"          => { "number" => 1, "label" => "Processing URLs" },
      "step_2_discovery"     => { "number" => 2, "label" => "Discovering content" },
      "step_3_parallel_io"   => { "number" => 3, "label" => "Fetching content" },
      "phase_1_research"     => { "number" => 4, "label" => "Researching" },
      "phase_2_write"        => { "number" => 5, "label" => "Writing" },
      "phase_3_source_audit" => { "number" => 6, "label" => "Auditing sources" },
      "reingesting"          => { "number" => 1, "label" => "Processing URLs" },
    }

    expected.each do |status, info|
      @new_post.update!(generation_status: status, async_job_type: "reingesting")
      get generation_status_admin_post_path(@new_post), as: :json
      json = JSON.parse(response.body)

      assert_not_nil json["step"], "Expected step info for status '#{status}'"
      assert_equal info["number"], json["step"]["number"], "Wrong step number for '#{status}'"
      assert_equal 6, json["step"]["total"], "Wrong total for '#{status}'"
      assert_equal info["label"], json["step"]["label"], "Wrong label for '#{status}'"
    end
  end

  test "generation_status returns step info for regen statuses" do
    expected = {
      "phase_1_research"     => { "number" => 1, "label" => "Researching" },
      "phase_2_write"        => { "number" => 2, "label" => "Writing" },
      "phase_3_source_audit" => { "number" => 3, "label" => "Auditing sources" },
      "generating"           => { "number" => 1, "label" => "Researching" },
    }

    expected.each do |status, info|
      @new_post.update!(generation_status: status, async_job_type: "regenerating")
      get generation_status_admin_post_path(@new_post), as: :json
      json = JSON.parse(response.body)

      assert_not_nil json["step"], "Expected step info for status '#{status}'"
      assert_equal info["number"], json["step"]["number"], "Wrong step number for '#{status}'"
      assert_equal 3, json["step"]["total"], "Wrong total for '#{status}'"
      assert_equal info["label"], json["step"]["label"], "Wrong label for '#{status}'"
    end
  end

  test "generation_status returns step info for lfg_mega_regen chain" do
    # Part A: steps 1-3 of 7
    @new_post.update!(generation_status: "phase_1_research", async_job_type: "lfg_mega_regen_a")
    get generation_status_admin_post_path(@new_post), as: :json
    json = JSON.parse(response.body)
    assert_equal 1, json["step"]["number"]
    assert_equal 7, json["step"]["total"]
    assert_includes json["step"]["label"], "Part A"

    # Part B: steps 4-7 of 7
    @new_post.update!(generation_status: "comparing_versions", async_job_type: "lfg_mega_regen_b")
    get generation_status_admin_post_path(@new_post), as: :json
    json = JSON.parse(response.body)
    assert_equal 4, json["step"]["number"]
    assert_equal 7, json["step"]["total"]
    assert_includes json["step"]["label"], "Part B"
  end

  test "generation_status handles writer_edit prelude (generating) without crashing" do
    # Regression: writer_edit config has steps: [] with transitional "generating" => 0.
    # Nil-guard was bypassed because 0 is truthy, causing steps[0][1] to raise
    # NoMethodError: undefined method '[]' for nil and 500 the status poll. That
    # killed the Writer Chat "Execute" button UX — endless loading, then UI reset.
    @new_post.update!(generation_status: "generating", async_job_type: "writer_edit")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generating", json["status"]
    assert_equal 1, json["step"]["number"]
    assert_nil json["step"]["total"]
    assert_match(/starting/i, json["step"]["label"])
  end

  test "generation_status returns step info for writer_edit dynamic steps" do
    @new_post.update!(generation_status: "writer_step_2_of_5", async_job_type: "writer_edit")

    get generation_status_admin_post_path(@new_post), as: :json

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 2, json["step"]["number"]
    assert_equal 5, json["step"]["total"]
    assert_equal "Applying edit 2 of 5", json["step"]["label"]
  end

  test "generation_status returns nil step for non-step statuses" do
    @new_post.update!(generation_status: "generated")

    get generation_status_admin_post_path(@new_post), as: :json

    json = JSON.parse(response.body)
    assert_nil json["step"]
  end

  test "generation_status includes processing_run data when present" do
    @new_post.update!(generation_status: "step_3_parallel_io")
    ProcessingRun.create!(
      post: @new_post,
      job_type: "PostReingestJob",
      job_id: SecureRandom.uuid,
      status: "running",
      started_at: 1.minute.ago,
      work_items_total: 7,
      work_items_success: 3,
      work_items_failed: 1
    )

    get generation_status_admin_post_path(@new_post), as: :json

    json = JSON.parse(response.body)
    run_data = json["processing_run"]
    assert_not_nil run_data
    assert_equal 7, run_data["work_items_total"]
    assert_equal 3, run_data["work_items_success"]
    assert_equal 1, run_data["work_items_failed"]
  end

  test "generation_status returns nil processing_run when none exists" do
    @new_post.update!(generation_status: "generating")

    get generation_status_admin_post_path(@new_post), as: :json

    json = JSON.parse(response.body)
    assert_nil json["processing_run"]
  end

  test "regenerate sets async_job fields" do
    post_with_bundle = create_post_with_bundle("Async Regen", generation_status: "generated")

    assert_enqueued_with(job: PostRegenerationJob) do
      post regenerate_admin_post_path(post_with_bundle)
    end

    post_with_bundle.reload
    assert_equal "regenerating", post_with_bundle.async_job_type
    assert_not_nil post_with_bundle.async_job_started_at
  end

  test "reingest sets async_job fields" do
    post_with_bundle = create_post_with_bundle("Async Reingest", generation_status: "generated")

    assert_enqueued_with(job: PostReingestJob) do
      post reingest_admin_post_path(post_with_bundle)
    end

    post_with_bundle.reload
    assert_equal "reingesting", post_with_bundle.async_job_type
    assert_not_nil post_with_bundle.async_job_started_at
  end

  # ─────────────────────────────────────────────────────────
  # sync_garry tests
  # ─────────────────────────────────────────────────────────

  test "sync_garry enqueues XIngestionJob for garry account" do
    garry = x_accounts(:garrytan)

    assert_enqueued_with(job: XIngestionJob, args: [garry.id]) do
      post sync_garry_admin_posts_path
    end

    assert_redirected_to pending_admin_posts_path
    assert_match /sync started/i, flash[:notice]
  end

  test "sync_garry handles missing garry account" do
    # Temporarily unmark Garry's account so garry_account returns nil
    x_accounts(:garrytan).update_column(:is_garry, false)

    post sync_garry_admin_posts_path

    assert_redirected_to pending_admin_posts_path
    assert_match /not found/i, flash[:alert]
  end

  test "non-admin cannot sync_garry" do
    sign_out_and_sign_in_as(users(:verified_user))

    assert_no_enqueued_jobs(only: XIngestionJob) do
      post sync_garry_admin_posts_path
    end

    assert_response :redirect
  end

  test "sync_garry returns turbo_stream response" do
    garry = x_accounts(:garrytan)

    assert_enqueued_with(job: XIngestionJob, args: [garry.id]) do
      post sync_garry_admin_posts_path, as: :turbo_stream
    end

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /sync-garry-container/, response.body
    assert_match /Sync initiated/, response.body
  end

  test "sync_garry turbo_stream handles missing garry account" do
    x_accounts(:garrytan).update_column(:is_garry, false)

    post sync_garry_admin_posts_path, as: :turbo_stream

    assert_response :success
    assert_match /turbo-stream/, response.content_type
    assert_match /not found/i, response.body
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
