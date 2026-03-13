# frozen_string_literal: true

require "test_helper"

class VideoGenTest < ActiveSupport::TestCase
  setup do
    @user = users(:one)
  end

  # ─── Validations ───────────────────────────────────────────

  test "requires instructions" do
    vg = VideoGen.new(created_by: @user)
    refute vg.valid?
    assert_includes vg.errors[:instructions], "can't be blank"
  end

  test "auto-generates topic from first non-URL line of instructions" do
    vg = VideoGen.create!(
      instructions: "Create a video about housing policy\n\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ",
      created_by: @user
    )
    assert_equal "Create a video about housing policy", vg.topic
  end

  test "auto-generates topic skipping URL-only instructions" do
    vg = VideoGen.create!(
      instructions: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      created_by: @user
    )
    assert_equal "Video Gen", vg.topic
  end

  test "does not overwrite explicit topic" do
    vg = VideoGen.create!(
      topic: "Custom Topic",
      instructions: "Some instructions",
      created_by: @user
    )
    assert_equal "Custom Topic", vg.topic
  end

  test "creates with valid attributes" do
    vg = VideoGen.create!(
      instructions: "Analyze this video https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      created_by: @user
    )
    assert_equal "pending", vg.status
    assert_equal "pending", vg.review_status
    assert_equal 0, vg.error_count
  end

  test "validates status inclusion" do
    vg = VideoGen.new(topic: "Test", instructions: "Test", created_by: @user, status: "bogus")
    refute vg.valid?
    assert_includes vg.errors[:status], "is not included in the list"
  end

  test "validates review_status inclusion" do
    vg = VideoGen.new(topic: "Test", instructions: "Test", created_by: @user, review_status: "bogus")
    refute vg.valid?
    assert_includes vg.errors[:review_status], "is not included in the list"
  end

  # ─── URL extraction ────────────────────────────────────────

  test "extract_urls! populates source_urls from instructions" do
    vg = VideoGen.create!(
      topic: "Housing",
      instructions: "Check https://www.youtube.com/watch?v=dQw4w9WgXcQ and https://example.com",
      created_by: @user
    )

    vg.extract_urls!

    assert_equal 2, vg.source_urls.length
    assert_includes vg.source_urls, "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    assert_includes vg.source_urls, "https://example.com"
  end

  test "extract_urls! handles instructions with no URLs" do
    vg = VideoGen.create!(
      topic: "Housing",
      instructions: "No URLs here",
      created_by: @user
    )

    vg.extract_urls!
    assert_equal [], vg.source_urls
  end

  # ─── State machine ─────────────────────────────────────────

  test "transition_to! advances state" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user)

    vg.transition_to!("processing_urls")
    assert_equal "processing_urls", vg.status

    vg.transition_to!("transcribing")
    assert_equal "transcribing", vg.status
  end

  test "transition_to! is idempotent for same state" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user, status: "transcribing")

    vg.transition_to!("transcribing")
    assert_equal "transcribing", vg.status
  end

  test "transition_to! skips backward transitions" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user, status: "researching")

    vg.transition_to!("processing_urls")
    assert_equal "researching", vg.status, "Should not go backward"
  end

  test "transition_to! allows failed from any state" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user, status: "researching")

    vg.transition_to!("failed")
    assert_equal "failed", vg.status
  end

  test "fail! sets error details" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user)

    vg.fail!("Something went wrong")

    assert_equal "failed", vg.status
    assert_equal "Something went wrong", vg.last_error
    assert_equal 1, vg.error_count
  end

  test "fail! increments error_count" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user, error_count: 2)

    vg.fail!("Error again")

    assert_equal 3, vg.error_count
  end

  # ─── Review ────────────────────────────────────────────────

  test "approve! sets review status" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user, status: "completed")

    vg.approve!(@user)

    assert_equal "approved", vg.review_status
    assert_equal @user, vg.reviewed_by
    assert_not_nil vg.reviewed_at
  end

  test "reject! sets review status" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user, status: "completed")

    vg.reject!(@user)

    assert_equal "rejected", vg.review_status
    assert_equal @user, vg.reviewed_by
  end

  # ─── Query helpers ─────────────────────────────────────────

  test "processing? returns true for active pipeline states" do
    vg = VideoGen.new(status: "transcribing")
    assert vg.processing?

    vg.status = "mosaic_processing"
    assert vg.processing?
  end

  test "processing? returns false for terminal states" do
    assert_not VideoGen.new(status: "pending").processing?
    assert_not VideoGen.new(status: "completed").processing?
    assert_not VideoGen.new(status: "failed").processing?
  end

  test "retryable? is true only when failed" do
    assert VideoGen.new(status: "failed").retryable?
    refute VideoGen.new(status: "pending").retryable?
    refute VideoGen.new(status: "completed").retryable?
  end

  # ─── Associations ──────────────────────────────────────────

  test "input_sources and output_sources scopes" do
    vg = VideoGen.create!(topic: "T", instructions: "I", created_by: @user)
    source = content_sources(:garry_tweet)

    input_media = ContentMedia.create!(
      content_source: source, media_type: "video", position: 0, source_id: "input_1"
    )
    output_media = ContentMedia.create!(
      content_source: source, media_type: "video", position: 1, source_id: "output_1"
    )

    VideoGenSource.create!(video_gen: vg, content_media: input_media, role: "input")
    VideoGenSource.create!(video_gen: vg, content_media: output_media, role: "output")

    assert_equal [input_media], vg.input_media.to_a
    assert_equal [output_media], vg.output_media.to_a
  end

  # ─── Scopes ────────────────────────────────────────────────

  test "active scope excludes completed and failed" do
    vg_active = VideoGen.create!(topic: "T", instructions: "I", created_by: @user, status: "transcribing")
    vg_done = VideoGen.create!(topic: "T2", instructions: "I2", created_by: @user, status: "completed")
    vg_fail = VideoGen.create!(topic: "T3", instructions: "I3", created_by: @user, status: "failed")

    active_ids = VideoGen.active.pluck(:id)
    assert_includes active_ids, vg_active.id
    refute_includes active_ids, vg_done.id
    refute_includes active_ids, vg_fail.id
  end
end
