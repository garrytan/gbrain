# frozen_string_literal: true

require "test_helper"

class MosaicWebhookHandlerTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @user = users(:one)
    @handler = MosaicWebhookHandler.new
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
      "progress" => 50,
      "node_status_counts" => { "completed" => 1, "running" => 1 }
    })

    vg.reload
    assert_equal 50, vg.mosaic_metadata["progress"]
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
        "outputs" => [{ "url" => "https://mosaic.so/clip1.mp4" }]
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
        "outputs" => [{ "url" => "https://mosaic.so/clip1.mp4" }]
      })
    end
  end
end
