require "test_helper"

class ProcessUploadedMediaJobTest < ActiveJob::TestCase
  setup do
    @source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    @media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded,
      metadata: { "source" => "manual_upload" }
    )
    @media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )
  end

  test "is enqueued to high_memory queue" do
    assert_equal "high_memory", ProcessUploadedMediaJob.new.queue_name
  end

  test "can be enqueued with media id" do
    assert_enqueued_with(job: ProcessUploadedMediaJob, args: [@media.id]) do
      ProcessUploadedMediaJob.perform_later(@media.id)
    end
  end

  test "extracts dimensions from image" do
    # Stub MediaTextExtractor to avoid API calls
    MediaTextExtractor.any_instance.stubs(:extract_text).returns(nil)

    ProcessUploadedMediaJob.perform_now(@media.id)

    @media.reload
    assert @media.metadata["width"].present?, "Width should be extracted"
    assert @media.metadata["height"].present?, "Height should be extracted"
  end

  test "runs OCR via MediaTextExtractor" do
    MediaTextExtractor.any_instance.expects(:extract_text).with(@media).once

    ProcessUploadedMediaJob.perform_now(@media.id)
  end

  test "marks media as complete on success" do
    MediaTextExtractor.any_instance.stubs(:extract_text).returns(nil)

    ProcessUploadedMediaJob.perform_now(@media.id)

    @media.reload
    assert_equal "complete", @media.processing_status
  end

  test "updates parent ContentSource with visual description" do
    MediaTextExtractor.any_instance.stubs(:extract_text).with(@media) do |m|
      m.update!(visual_description: "A red image", extracted_text: nil)
    end

    ProcessUploadedMediaJob.perform_now(@media.id)

    @source.reload
    assert_equal "A red image", @source.raw_content
  end

  test "marks media as error on failure" do
    MediaTextExtractor.any_instance.stubs(:extract_text).raises(StandardError.new("OCR failed"))

    ProcessUploadedMediaJob.perform_now(@media.id)

    @media.reload
    assert_equal "error", @media.processing_status
    assert_includes @media.last_error, "OCR failed"
  end

  test "skips non-photo non-video media" do
    youtube_media = @source.content_media.create!(
      media_type: :youtube,
      processing_status: :downloaded
    )

    # Should not raise or call anything
    MediaTextExtractor.any_instance.expects(:extract_text).never
    VideoFrameExtractor.expects(:extract).never

    ProcessUploadedMediaJob.perform_now(youtube_media.id)
  end

  # ─────────────────────────────────────────────────────────
  # Video processing tests
  # ─────────────────────────────────────────────────────────

  test "processes video: calls VideoFrameExtractor.extract" do
    video_media = create_video_media

    stub_video_pipeline(video_media)
    VideoFrameExtractor.expects(:extract).with(video_media, 0).once

    ProcessUploadedMediaJob.perform_now(video_media.id)
  end

  test "processes video: calls VideoTranscriber#transcribe_single" do
    video_media = create_video_media

    stub_video_pipeline(video_media)
    VideoTranscriber.any_instance.expects(:transcribe_single).with(video_media).once

    ProcessUploadedMediaJob.perform_now(video_media.id)
  end

  test "processes video: transitions through processing_transcription status" do
    video_media = create_video_media

    stub_video_pipeline(video_media)

    # Capture the status that VideoTranscriber sees
    transcriber_saw_status = nil
    VideoTranscriber.any_instance.stubs(:transcribe_single).with do |m|
      transcriber_saw_status = m.processing_status
      true
    end

    ProcessUploadedMediaJob.perform_now(video_media.id)

    # The status should have been :processing_transcription when transcriber was called
    assert_equal "processing_transcription", transcriber_saw_status
  end

  test "processes video: extracts duration via ffprobe" do
    video_media = create_video_media

    stub_video_pipeline(video_media)
    # Stub ffprobe to return 42.5 seconds
    Open3.stubs(:capture3).with("ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", anything).returns(["42.5\n", "", stub(success?: true)])
    # Stub ffmpeg for reencode (returns failure so we skip reencode)
    Open3.stubs(:capture3).with("ffmpeg", "-y", "-i", anything, "-c:v", "libx264", "-crf", "28", "-preset", "medium", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", anything).returns(["", "error", stub(success?: false)])

    ProcessUploadedMediaJob.perform_now(video_media.id)

    video_media.reload
    assert_equal 42500, video_media.metadata["duration_millis"]
  end

  test "processes video: marks error on failure" do
    video_media = create_video_media

    stub_video_duration(video_media)
    stub_reencode_failure
    VideoFrameExtractor.stubs(:extract).raises(StandardError.new("FFmpeg failed"))

    ProcessUploadedMediaJob.perform_now(video_media.id)

    video_media.reload
    assert_equal "error", video_media.processing_status
    assert_includes video_media.last_error, "FFmpeg failed"
  end

  test "processes video: updates source with transcript" do
    video_media = create_video_media

    stub_video_pipeline(video_media)
    VideoTranscriber.any_instance.stubs(:transcribe_single).with(video_media) do |m|
      m.update!(extracted_text: "Hello world from the video")
    end

    ProcessUploadedMediaJob.perform_now(video_media.id)

    @source.reload
    assert_equal "Hello world from the video", @source.raw_content
  end

  test "processes video: marks complete on success" do
    video_media = create_video_media

    stub_video_pipeline(video_media)

    ProcessUploadedMediaJob.perform_now(video_media.id)

    video_media.reload
    assert_equal "complete", video_media.processing_status
  end

  test "processes video: survives re-encode failure gracefully" do
    video_media = create_video_media

    stub_video_duration(video_media)
    stub_reencode_failure
    thumbnail = @source.content_media.create!(media_type: :photo, processing_status: :complete)
    VideoFrameExtractor.stubs(:extract).returns(thumbnail)
    VideoTranscriber.any_instance.stubs(:transcribe_single)

    ProcessUploadedMediaJob.perform_now(video_media.id)

    video_media.reload
    # Should still complete despite re-encode failure
    assert_equal "complete", video_media.processing_status
    # Should NOT have compression metadata
    assert_nil video_media.metadata["compression_ratio"]
  end

  test "skips media without attached file" do
    detached_media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded
    )
    # No file attached

    MediaTextExtractor.any_instance.expects(:extract_text).never

    ProcessUploadedMediaJob.perform_now(detached_media.id)
  end

  test "handles non-existent media gracefully" do
    # Should not raise
    assert_nothing_raised do
      ProcessUploadedMediaJob.perform_now(-1)
    end
  end

  private

  def create_video_media
    media = @source.content_media.create!(
      media_type: :video,
      processing_status: :downloaded,
      metadata: { "source" => "manual_upload" }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test_video.mp4",
      content_type: "video/mp4"
    )
    media
  end

  def stub_video_pipeline(video_media)
    stub_video_duration(video_media)
    stub_reencode_failure  # Skip reencode by default
    thumbnail = @source.content_media.create!(media_type: :photo, processing_status: :complete)
    VideoFrameExtractor.stubs(:extract).returns(thumbnail)
    VideoTranscriber.any_instance.stubs(:transcribe_single)
  end

  def stub_video_duration(video_media)
    require "open3"
    Open3.stubs(:capture3).with(
      "ffprobe", "-v", "error", "-show_entries", "format=duration",
      "-of", "csv=p=0", anything
    ).returns(["10.0\n", "", stub(success?: true)])
  end

  def stub_reencode_failure
    require "open3"
    Open3.stubs(:capture3).with(
      "ffmpeg", "-y", "-i", anything,
      "-c:v", "libx264", "-crf", "28", "-preset", "medium",
      "-c:a", "aac", "-b:a", "128k",
      "-movflags", "+faststart",
      anything
    ).returns(["", "error", stub(success?: false)])
  end
end
