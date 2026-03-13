# frozen_string_literal: true

require "test_helper"

class MosaicWebhookHandlerTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @user = users(:one)
    @handler = MosaicWebhookHandler.new
  end

  test "handle returns early when run_id is nil" do
    assert_nothing_raised do
      @handler.handle({ "run_id" => nil, "flag" => "RUN_FINISHED" })
    end
  end

  test "handle returns early when run_id is blank" do
    assert_nothing_raised do
      @handler.handle({ "flag" => "RUN_FINISHED" })
    end
  end

  test "handle ignores unknown run_id" do
    assert_nothing_raised do
      @handler.handle({ "run_id" => "unknown_123", "flag" => "RUN_FINISHED" })
    end
  end

  test "handle RUN_STARTED transitions to mosaic_processing" do
    vg = VideoGen.create!(
      topic: "T", instructions: "I", created_by: @user,
      status: "mosaic_queued", mosaic_run_id: "run_test_1"
    )

    @handler.handle({ "run_id" => "run_test_1", "flag" => "RUN_STARTED" })

    vg.reload
    assert_equal "mosaic_processing", vg.status
  end

  test "handle RUN_PROGRESS updates metadata" do
    vg = VideoGen.create!(
      topic: "T", instructions: "I", created_by: @user,
      status: "mosaic_processing", mosaic_run_id: "run_test_2"
    )

    @handler.handle({
      "run_id" => "run_test_2",
      "flag" => "RUN_PROGRESS",
      "node_status_counts" => { "completed" => 2, "in_progress" => 2, "failed" => 0 },
      "updated_nodes" => [{ "original_node_id" => "node_1", "status" => "completed" }]
    })

    vg.reload
    assert_equal 50, vg.mosaic_metadata["progress"]
    assert_equal 2, vg.mosaic_metadata["node_status_counts"]["completed"]
  end

  test "handle RUN_FINISHED transitions to completed and enqueues download" do
    vg = VideoGen.create!(
      topic: "T", instructions: "I", created_by: @user,
      status: "mosaic_processing", mosaic_run_id: "run_test_3"
    )

    assert_enqueued_with(job: ClipDownloadJob) do
      @handler.handle({
        "run_id" => "run_test_3",
        "flag" => "RUN_FINISHED",
        "outputs" => [{ "video_url" => "https://storage.googleapis.com/mosaic-outputs/clip1.mp4" }]
      })
    end

    vg.reload
    assert_equal "completed", vg.status
    assert_equal 1, vg.mosaic_metadata["outputs"].length
  end

  test "handle RUN_FINISHED is idempotent when output clips exist" do
    vg = VideoGen.create!(
      topic: "T", instructions: "I", created_by: @user,
      status: "completed", mosaic_run_id: "run_test_4"
    )

    source = content_sources(:garry_tweet)
    media = ContentMedia.create!(content_source: source, media_type: "video", position: 0, source_id: "existing_clip")
    VideoGenSource.create!(video_gen: vg, content_media: media, role: "output")

    assert_no_enqueued_jobs(only: ClipDownloadJob) do
      @handler.handle({
        "run_id" => "run_test_4",
        "flag" => "RUN_FINISHED",
        "outputs" => [{ "video_url" => "https://storage.googleapis.com/mosaic-outputs/clip1.mp4" }]
      })
    end
  end
end
