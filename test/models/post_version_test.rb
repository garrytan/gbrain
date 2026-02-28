require "test_helper"

class PostVersionTest < ActiveSupport::TestCase
  setup do
    @post = Post.create!(
      author: User.garry_tan,
      title: "Original Title",
      subtitle: "Original subtitle",
      status: :draft,
      generation_status: :generated,
      visibility: :public,
      structured_content: {
        "tldr" => "Original TL;DR",
        "body" => "Original body content",
        "meta" => { "confidence" => "high" }
      },
      research_context: { "key_facts" => ["fact1"] },
      outline: { "hook" => "test hook" },
      image_caption: "A test image",
      user_prompt: "make it better",
      generated_at: 1.hour.ago
    )

    # Create a channel and classify
    @channel = Channel.find_or_create_by!(name: "Housing") do |c|
      c.channel_type = "issue"
      c.display_name = "Housing"
    end
    @post.post_classifications.find_or_create_by!(channel: @channel) do |pc|
      pc.confidence = 0.9
      pc.inherited = false
    end
  end

  # ─────────────────────────────────────────────────────────
  # SNAPSHOT CREATION
  # ─────────────────────────────────────────────────────────

  test "snapshot! captures all SNAPSHOT_FIELDS" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")

    PostVersion::SNAPSHOT_FIELDS.each do |field|
      assert version.content_snapshot.key?(field),
        "Snapshot should include #{field}"
      expected = @post.send(field)
      actual = version.content_snapshot[field]
      if expected.nil?
        assert_nil actual, "Snapshot #{field} should be nil"
      else
        assert_equal expected, actual, "Snapshot #{field} should match post value"
      end
    end
  end

  test "snapshot! captures channel_names" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")

    assert_includes version.content_snapshot["channel_names"], "Housing"
  end

  test "snapshot! auto-increments version_number" do
    v1 = PostVersion.snapshot!(@post, trigger: "regeneration")
    v2 = PostVersion.snapshot!(@post, trigger: "regeneration")
    v3 = PostVersion.snapshot!(@post, trigger: "regeneration")

    assert_equal 1, v1.version_number
    assert_equal 2, v2.version_number
    assert_equal 3, v3.version_number
  end

  test "snapshot! links to processing_run when provided" do
    run = ProcessingRun.start!(job_id: SecureRandom.uuid, post: @post)
    version = PostVersion.snapshot!(@post, trigger: "regeneration", processing_run: run)

    assert_equal run, version.superseded_by_processing_run
  end

  test "snapshot! with nil/empty fields" do
    @post.update!(subtitle: nil, image_caption: nil, outline: nil)
    version = PostVersion.snapshot!(@post, trigger: "regeneration")

    assert_nil version.content_snapshot["subtitle"]
    assert_nil version.content_snapshot["image_caption"]
    assert_nil version.content_snapshot["outline"]
  end

  # ─────────────────────────────────────────────────────────
  # RESTORE
  # ─────────────────────────────────────────────────────────

  test "restore_to_post! copies all fields back" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")

    # Change the post
    @post.update!(title: "Changed Title", subtitle: "Changed sub")

    version.restore_to_post!
    @post.reload

    assert_equal "Original Title", @post.title
    assert_equal "Original subtitle", @post.subtitle
    assert_equal "edited", @post.generation_status
  end

  test "restore_to_post! restores channels" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")

    # Remove channels from post
    @post.post_classifications.destroy_all
    assert_equal 0, @post.channels.count

    version.restore_to_post!
    @post.reload

    assert_equal 1, @post.channels.count
    assert_includes @post.channels.pluck(:name), "Housing"
  end

  test "restore_to_post! sets generation_status to edited" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")
    @post.update!(generation_status: :generated)

    version.restore_to_post!
    @post.reload

    assert_equal "edited", @post.generation_status
  end

  test "restore_to_post! nils stale featured_content_media_id" do
    # Create a real media record, snapshot it, then delete the media
    source = ContentSource.create!(
      source_url: "test://media-#{SecureRandom.hex(4)}",
      source_type: :uploaded_image,
      title: "Test media"
    )
    media = source.content_media.create!(media_type: :photo, processing_status: :complete)
    @post.update!(featured_content_media: media)

    version = PostVersion.snapshot!(@post, trigger: "regeneration")

    # Delete the media, then clear the FK on post
    @post.update!(featured_content_media: nil)
    media.destroy!

    # Restore should nil the reference since the media no longer exists
    version.restore_to_post!
    @post.reload

    assert_nil @post.featured_content_media_id,
      "Should nil out stale media reference"
  end

  test "restore_to_post! creates pre-restore snapshot" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")
    @post.update!(title: "Changed Title")

    assert_difference "PostVersion.count", 1 do
      version.restore_to_post!
    end

    restore_version = @post.post_versions.order(version_number: :desc).first
    assert_equal "restore", restore_version.snapshot_trigger
    assert_equal "Changed Title", restore_version.content_snapshot["title"]
  end

  # ─────────────────────────────────────────────────────────
  # MANUAL EDIT VERSIONING
  # ─────────────────────────────────────────────────────────

  test "record_manual_edit! creates new manual version on first edit" do
    assert_difference "PostVersion.count", 1 do
      PostVersion.record_manual_edit!(@post, changed_fields: ["title"], user: User.garry_tan)
    end

    version = @post.post_versions.last
    assert_equal "manual", version.snapshot_trigger
    assert_equal 1, version.edit_log.size
    assert_equal ["title"], version.edit_log.first["changed_fields"]
  end

  test "record_manual_edit! updates existing unsealed manual version" do
    PostVersion.record_manual_edit!(@post, changed_fields: ["title"], user: User.garry_tan)

    assert_no_difference "PostVersion.count" do
      PostVersion.record_manual_edit!(@post, changed_fields: ["subtitle"], user: User.garry_tan)
    end

    version = @post.post_versions.last
    assert_equal 2, version.edit_log.size
    assert_equal ["subtitle"], version.edit_log.last["changed_fields"]
  end

  test "record_manual_edit! appends to edit_log with timestamp and user" do
    PostVersion.record_manual_edit!(@post, changed_fields: ["title"], user: User.garry_tan)

    entry = @post.post_versions.last.edit_log.first
    assert_equal User.garry_tan.id, entry["by_user_id"]
    assert_equal ["title"], entry["changed_fields"]
    assert entry["at"].present?, "Should have a timestamp"
  end

  test "record_manual_edit! creates new manual version after AI regen seals previous" do
    # Create a manual version
    PostVersion.record_manual_edit!(@post, changed_fields: ["title"], user: User.garry_tan)

    # AI regeneration seals the manual version
    PostVersion.snapshot!(@post, trigger: "regeneration")

    # Next manual edit should create a NEW manual version (not update the sealed one)
    assert_difference "PostVersion.count", 1 do
      PostVersion.record_manual_edit!(@post, changed_fields: ["subtitle"], user: User.garry_tan)
    end

    versions = @post.post_versions.order(version_number: :asc)
    assert_equal 3, versions.count
    assert_equal "manual", versions.first.snapshot_trigger
    assert_equal "regeneration", versions.second.snapshot_trigger
    assert_equal "manual", versions.third.snapshot_trigger
  end

  # ─────────────────────────────────────────────────────────
  # SEALING
  # ─────────────────────────────────────────────────────────

  test "sealed? returns true when newer non-manual version exists" do
    manual = PostVersion.record_manual_edit!(@post, changed_fields: ["title"], user: User.garry_tan)
    PostVersion.snapshot!(@post, trigger: "regeneration")

    assert manual.sealed?, "Manual version should be sealed after regeneration"
  end

  test "sealed? returns false when only manual versions follow" do
    manual = PostVersion.record_manual_edit!(@post, changed_fields: ["title"], user: User.garry_tan)

    refute manual.sealed?, "Manual version should not be sealed without a regen"
  end

  # ─────────────────────────────────────────────────────────
  # CONVENIENCE ACCESSORS
  # ─────────────────────────────────────────────────────────

  test "title accessor reads from content_snapshot" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")
    assert_equal "Original Title", version.title
  end

  test "tldr accessor reads from structured_content" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")
    assert_equal "Original TL;DR", version.tldr
  end

  test "body accessor reads from structured_content" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")
    assert_equal "Original body content", version.body
  end

  test "channel_names accessor reads from content_snapshot" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")
    assert_includes version.channel_names, "Housing"
  end

  # ─────────────────────────────────────────────────────────
  # PROCESSING RUN DELEGATION
  # ─────────────────────────────────────────────────────────

  test "delegation methods return ProcessingRun data" do
    run = ProcessingRun.start!(job_id: SecureRandom.uuid, post: @post)
    run.update_columns(
      generation_prompt: "test prompt",
      generation_response: '{"title": "test"}',
      research_prompt: "research prompt",
      research_response: "research response"
    )

    version = PostVersion.snapshot!(@post, trigger: "regeneration", processing_run: run)

    assert_equal "test prompt", version.generation_prompt
    assert_equal '{"title": "test"}', version.generation_response
    assert_equal "research prompt", version.research_prompt
    assert_equal "research response", version.research_response
  end

  test "delegation methods return nil when no ProcessingRun linked" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")

    assert_nil version.generation_prompt
    assert_nil version.generation_response
    assert_nil version.research_prompt
    assert_nil version.research_response
  end

  # ─────────────────────────────────────────────────────────
  # DRIFT GUARD
  # ─────────────────────────────────────────────────────────

  test "SNAPSHOT_FIELDS covers REGENERATION_FIELDS" do
    regen_fields = PostRegenerationService::REGENERATION_FIELDS
    snapshot_fields = PostVersion::SNAPSHOT_FIELDS

    missing = regen_fields - snapshot_fields
    assert_empty missing,
      "PostVersion::SNAPSHOT_FIELDS is missing fields that PostRegenerationService overwrites: #{missing.join(', ')}"
  end

  # ─────────────────────────────────────────────────────────
  # SCOPES
  # ─────────────────────────────────────────────────────────

  test "select_for_list includes snapshot_title" do
    PostVersion.snapshot!(@post, trigger: "regeneration")

    versions = PostVersion.where(post: @post).select_for_list.ordered
    assert_equal "Original Title", versions.first.snapshot_title
  end

  # ─────────────────────────────────────────────────────────
  # FULL LIFECYCLE INTEGRATION
  # ─────────────────────────────────────────────────────────

  test "full lifecycle: generate → edit × 2 → regen → edit × 2" do
    # Phase 1: Manual edits (should create 1 manual version, accumulating edits)
    @post.update!(title: "Edited Title 1")
    PostVersion.record_manual_edit!(@post, changed_fields: ["title"], user: User.garry_tan)

    @post.update!(subtitle: "Edited Sub")
    PostVersion.record_manual_edit!(@post, changed_fields: ["subtitle"], user: User.garry_tan)

    assert_equal 1, @post.post_versions.count, "Should have 1 manual version (accumulated)"
    manual_v1 = @post.post_versions.first
    assert_equal 2, manual_v1.edit_log.size
    refute manual_v1.sealed?

    # Phase 2: Regeneration — creates snapshot of current state
    PostVersion.snapshot!(@post, trigger: "regeneration")

    assert_equal 2, @post.post_versions.count
    assert manual_v1.reload.sealed?, "Manual version should be sealed after regen"

    regen_v = @post.post_versions.order(version_number: :desc).first
    assert_equal "regeneration", regen_v.snapshot_trigger
    assert_equal "Edited Title 1", regen_v.title, "Regen snapshot should capture edited title"

    # Phase 3: More manual edits after regen (new manual version)
    @post.update!(title: "Edited Title 2")
    PostVersion.record_manual_edit!(@post, changed_fields: ["title"], user: User.garry_tan)

    @post.update!(subtitle: "Edited Sub 2")
    PostVersion.record_manual_edit!(@post, changed_fields: ["subtitle"], user: User.garry_tan)

    assert_equal 3, @post.post_versions.count
    manual_v2 = @post.post_versions.order(version_number: :desc).first
    assert_equal "manual", manual_v2.snapshot_trigger
    assert_equal 2, manual_v2.edit_log.size

    # Verify version numbering is sequential
    version_numbers = @post.post_versions.order(version_number: :asc).pluck(:version_number)
    assert_equal [1, 2, 3], version_numbers
  end

  # ─────────────────────────────────────────────────────────
  # SUB-VERSIONS (FACT-CHECK)
  # ─────────────────────────────────────────────────────────

  test "snapshot_fact_check! creates sub-version of current version" do
    # Create a base version first
    PostVersion.snapshot!(@post, trigger: "regeneration")

    fc_version = PostVersion.snapshot_fact_check!(@post)

    assert_equal 1, fc_version.version_number, "Should reuse current version_number"
    assert_equal 1, fc_version.sub_version, "Should increment sub_version"
    assert_equal "fact_check", fc_version.snapshot_trigger
  end

  test "snapshot_fact_check! increments sub_version on repeated calls" do
    PostVersion.snapshot!(@post, trigger: "regeneration")

    fc1 = PostVersion.snapshot_fact_check!(@post)
    fc2 = PostVersion.snapshot_fact_check!(@post)

    assert_equal 1, fc1.sub_version
    assert_equal 2, fc2.sub_version
    assert_equal fc1.version_number, fc2.version_number
  end

  test "snapshot_fact_check! defaults to version 1 when no versions exist" do
    assert_equal 0, @post.post_versions.count

    fc_version = PostVersion.snapshot_fact_check!(@post)

    assert_equal 1, fc_version.version_number
    assert_equal 1, fc_version.sub_version
    assert_equal "fact_check", fc_version.snapshot_trigger
  end

  test "snapshot_fact_check! captures current post state" do
    PostVersion.snapshot!(@post, trigger: "regeneration")

    @post.update!(title: "Updated After Regen")
    fc_version = PostVersion.snapshot_fact_check!(@post)

    assert_equal "Updated After Regen", fc_version.content_snapshot["title"]
  end

  test "snapshot_fact_check! links processing_run" do
    PostVersion.snapshot!(@post, trigger: "regeneration")
    run = ProcessingRun.start!(job_id: SecureRandom.uuid, post: @post)

    fc_version = PostVersion.snapshot_fact_check!(@post, processing_run: run)

    assert_equal run, fc_version.superseded_by_processing_run
  end

  test "display_version returns v1 for sub_version 0" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")

    assert_equal "v1", version.display_version
  end

  test "display_version returns v1.1 for sub_version 1" do
    PostVersion.snapshot!(@post, trigger: "regeneration")
    fc_version = PostVersion.snapshot_fact_check!(@post)

    assert_equal "v1.1", fc_version.display_version
  end

  test "ordered scope sorts sub-versions correctly" do
    PostVersion.snapshot!(@post, trigger: "regeneration")
    PostVersion.snapshot_fact_check!(@post)
    PostVersion.snapshot!(@post, trigger: "regeneration")

    versions = @post.post_versions.ordered
    # Should be: v2 (sub 0), v1.1 (sub 1), v1 (sub 0)
    assert_equal [2, 1, 1], versions.pluck(:version_number)
    assert_equal [0, 1, 0], versions.pluck(:sub_version)
  end

  test "snapshot! after sub-version creates new major version" do
    PostVersion.snapshot!(@post, trigger: "regeneration")   # v1
    PostVersion.snapshot_fact_check!(@post)                  # v1.1
    PostVersion.snapshot!(@post, trigger: "regeneration")   # v2

    versions = @post.post_versions.chronological
    assert_equal [[1, 0], [1, 1], [2, 0]],
      versions.pluck(:version_number, :sub_version)
  end
end
