# frozen_string_literal: true

require "test_helper"

class VideoGenProcessJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @user = users(:one)
    @content_source = content_sources(:garry_tweet)
  end

  test "enqueues MosaicSubmitJob after all steps complete" do
    vg = VideoGen.create!(
      topic: "Housing", instructions: "Test", created_by: @user,
      source_urls: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"]
    )

    # Pre-populate to skip URL processing
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video", position: 0, source_id: "process_test",
      extracted_text: "Test transcript",
      transcript_segments: [{ "text" => "Test", "start" => 0.0, "end" => 1.0 }]
    )
    VideoGenSource.create!(video_gen: vg, content_media: media, role: "input")

    # Stub AI services
    VideoResearchService.any_instance.stubs(:research!).returns({ key_moments: [], themes: [] })
    VideoScriptService.any_instance.stubs(:generate_script!).returns({ mosaic_prompt: "test" })

    # Pre-set research and script to allow past_status? checks
    vg.update!(
      research_output: { key_moments: [] },
      video_script: { mosaic_prompt: "test" },
      script_prompt: "test"
    )

    assert_enqueued_with(job: MosaicSubmitJob) do
      VideoGenProcessJob.perform_now(vg.id)
    end
  end

  test "fails when no video content found after URL processing" do
    vg = VideoGen.create!(
      topic: "Housing", instructions: "Test", created_by: @user,
      source_urls: ["https://example.com/article"]
    )

    assert_raises(RuntimeError, "No video content found") do
      VideoGenProcessJob.perform_now(vg.id)
    end

    vg.reload
    assert_equal "failed", vg.status
    assert_includes vg.last_error, "No video content"
  end

  test "fails when no transcripts available" do
    vg = VideoGen.create!(
      topic: "Housing", instructions: "Test", created_by: @user,
      source_urls: []
    )

    # Add media without transcript
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video", position: 0, source_id: "no_transcript_test"
    )
    VideoGenSource.create!(video_gen: vg, content_media: media, role: "input")

    # Stub transcriber to not produce anything (no file attached)
    VideoTranscriber.any_instance.stubs(:transcribe_with_timestamps).returns(:skipped)

    assert_raises(RuntimeError, "No transcripts available") do
      VideoGenProcessJob.perform_now(vg.id)
    end

    vg.reload
    assert_equal "failed", vg.status
  end
end
