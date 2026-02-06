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

    # Clean up any stale temp files from previous runs
    Dir.glob(Rails.root.join("tmp", "video_*")).each { |f| FileUtils.rm_f(f) }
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
    # Stub HTTP download to return fake video data
    fake_video_data = "fake video content"
    URI.stubs(:open).yields(StringIO.new(fake_video_data))

    # Stub public_url
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")

    # Stub FFmpeg to create a fake JPEG
    frame_jpg_data = File.read(Rails.root.join("test/fixtures/files/test_image.jpg"))
    VideoFrameExtractor.any_instance.stubs(:system).with do |*args|
      # Create the output file when ffmpeg is "called"
      if args.first == "ffmpeg"
        output_path = args.find { |a| a.to_s.end_with?("_frame.jpg") }
        if output_path
          File.write(output_path, frame_jpg_data)
        end
      end
      true
    end.returns(true)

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
    URI.stubs(:open).yields(StringIO.new("fake video"))
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")

    frame_jpg_data = File.read(Rails.root.join("test/fixtures/files/test_image.jpg"))
    VideoFrameExtractor.any_instance.stubs(:system).with do |*args|
      if args.first == "ffmpeg"
        output_path = args.find { |a| a.to_s.end_with?("_frame.jpg") }
        File.write(output_path, frame_jpg_data) if output_path
      end
      true
    end.returns(true)

    VideoFrameExtractor.extract(@video, 5.0)

    # Verify no temp files remain in tmp/
    tmp_files = Dir.glob(Rails.root.join("tmp", "video_#{@video.id}_*"))
    assert_empty tmp_files, "Temp files should be cleaned up"
  end

  test "extract cleans up temp files on failure" do
    URI.stubs(:open).yields(StringIO.new("fake video"))
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")

    # FFmpeg fails (doesn't create output file)
    VideoFrameExtractor.any_instance.stubs(:system).returns(false)

    assert_raises(VideoFrameExtractor::ExtractionError) do
      VideoFrameExtractor.extract(@video, 5.0)
    end

    # Verify temp files are cleaned up even on failure
    tmp_files = Dir.glob(Rails.root.join("tmp", "video_#{@video.id}_*"))
    assert_empty tmp_files, "Temp files should be cleaned up on failure"
  end

  test "extract handles FFmpeg failure" do
    URI.stubs(:open).yields(StringIO.new("fake video"))
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")

    # FFmpeg returns false (no output file created)
    VideoFrameExtractor.any_instance.stubs(:system).returns(false)

    error = assert_raises(VideoFrameExtractor::ExtractionError) do
      VideoFrameExtractor.extract(@video, 15.0)
    end

    assert_includes error.message, "FFmpeg failed"
  end

  test "extract uses correct FFmpeg arguments" do
    URI.stubs(:open).yields(StringIO.new("fake video"))
    @video.stubs(:public_url).returns("https://cdn.example.com/video.mp4")

    captured_args = nil
    frame_jpg_data = File.read(Rails.root.join("test/fixtures/files/test_image.jpg"))

    VideoFrameExtractor.any_instance.stubs(:system).with do |*args|
      captured_args = args.dup
      if args.first == "ffmpeg"
        output_path = args.find { |a| a.to_s.end_with?("_frame.jpg") }
        File.write(output_path, frame_jpg_data) if output_path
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
end
