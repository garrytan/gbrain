require "test_helper"

class VideoFrameExtractorTest < ActiveSupport::TestCase
  setup do
    @source = content_sources(:garry_tweet)

    @video = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      original_url: "https://video.twimg.com/ext_tw_video/123456/pu/vid/1280x720/sample.mp4",
      processing_status: :complete,
      metadata: { width: 1280, height: 720 }
    )

    @photo = ContentMedia.create!(
      content_source: @source,
      media_type: :photo,
      original_url: "https://pbs.twimg.com/media/photo.jpg",
      processing_status: :complete
    )

    @frame_jpg_data = File.read(Rails.root.join("test/fixtures/files/test_image.jpg"))
    @test_hex = SecureRandom.hex(4)
  end

  teardown do
    Dir.glob(Rails.root.join("tmp", "video_#{@video&.id}_#{@test_hex}*")).each { |f| FileUtils.rm_f(f) }
  end

  test "extract validates video media type" do
    error = assert_raises(VideoFrameExtractor::ExtractionError) do
      VideoFrameExtractor.extract(@photo, 5.0)
    end

    assert_includes error.message, "not a video"
  end

  test "extract validates video has accessible URL" do
    @video.stubs(:public_url).returns(nil)

    error = assert_raises(VideoFrameExtractor::ExtractionError) do
      VideoFrameExtractor.extract(@video, 5.0)
    end

    assert_includes error.message, "no accessible URL"
  end

  test "extract creates ContentMedia with correct attributes" do
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")
    stub_download_and_ffmpeg

    frame = VideoFrameExtractor.extract(@video, 10.5)

    assert frame.persisted?
    assert_equal "photo", frame.media_type
    assert_equal "thumbnail://frame/#{@video.id}/10.5", frame.original_url
    assert_equal "complete", frame.processing_status
    assert_equal "manual_frame_capture", frame.metadata["source"]
    assert_equal @video.id, frame.metadata["video_media_id"]
    assert_equal 10.5, frame.metadata["timestamp"]
    assert frame.file.attached?
    assert_equal frame, @video.reload.thumbnail
  end

  test "extract cleans up temp files on success" do
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")
    stub_download_and_ffmpeg

    VideoFrameExtractor.extract(@video, 5.0)

    tmp_files = Dir.glob(Rails.root.join("tmp", "video_#{@video.id}_#{@test_hex}*"))
    assert_empty tmp_files, "Temp files should be cleaned up"
  end

  test "extract cleans up temp files on failure" do
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")
    stub_download_only
    VideoFrameExtractor.any_instance.stubs(:system).returns(false)

    assert_raises(VideoFrameExtractor::ExtractionError) do
      VideoFrameExtractor.extract(@video, 5.0)
    end

    tmp_files = Dir.glob(Rails.root.join("tmp", "video_#{@video.id}_#{@test_hex}*"))
    assert_empty tmp_files, "Temp files should be cleaned up on failure"
  end

  test "extract handles FFmpeg failure" do
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")
    stub_download_only
    VideoFrameExtractor.any_instance.stubs(:system).returns(false)

    error = assert_raises(VideoFrameExtractor::ExtractionError) do
      VideoFrameExtractor.extract(@video, 15.0)
    end

    assert_includes error.message, "FFmpeg failed"
  end

  test "extract uses correct FFmpeg arguments" do
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")
    stub_download_only

    captured_args = nil
    VideoFrameExtractor.any_instance.stubs(:system).with do |*args|
      captured_args = args.dup
      if args.first == "ffmpeg"
        output_path = args.find { |a| a.to_s.end_with?("_frame.jpg") }
        File.write(output_path, @frame_jpg_data) if output_path
      end
      true
    end.returns(true)

    VideoFrameExtractor.extract(@video, 15.25)

    assert_equal "ffmpeg", captured_args[0]
    assert_includes captured_args, "-y"
    assert_includes captured_args, "-ss"
    assert_includes captured_args, "15.25"
    assert_includes captured_args, "-frames:v"
    assert_includes captured_args, "1"
    assert_includes captured_args, "-q:v"
    assert_includes captured_args, "2"
  end

  private

  # Create a real temp video file and stub download_video to return its path.
  # Avoids fragile class-level URI.stubs(:open) that fails in parallel tests.
  def create_temp_video_file
    path = Rails.root.join("tmp", "video_#{@video.id}_#{@test_hex}.mp4").to_s
    File.write(path, "fake video data")
    path
  end

  def stub_download_and_ffmpeg
    video_path = create_temp_video_file
    VideoFrameExtractor.any_instance.stubs(:download_video).returns(video_path)

    VideoFrameExtractor.any_instance.stubs(:system).with do |*args|
      if args.first == "ffmpeg"
        output_path = args.find { |a| a.to_s.end_with?("_frame.jpg") }
        File.write(output_path, @frame_jpg_data) if output_path
      end
      true
    end.returns(true)
  end

  def stub_download_only
    video_path = create_temp_video_file
    VideoFrameExtractor.any_instance.stubs(:download_video).returns(video_path)
  end
end
