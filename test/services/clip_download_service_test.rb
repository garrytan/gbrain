# frozen_string_literal: true

require "test_helper"

class ClipDownloadServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:one)
    @content_source = content_sources(:garry_tweet)
    @video_gen = VideoGen.create!(
      topic: "Housing clips", instructions: "Test", created_by: @user,
      status: "completed",
      mosaic_metadata: {
        "outputs" => [
          { "video_url" => "https://storage.googleapis.com/mosaic-outputs/clip1.mp4" },
          { "video_url" => "https://storage.googleapis.com/mosaic-outputs/clip2.mp4" }
        ]
      }
    )
  end

  # ─── Dedup guard ──────────────────────────────────────────

  test "download_clips! skips when output sources already exist" do
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video", position: 0, source_id: "existing_output"
    )
    VideoGenSource.create!(video_gen: @video_gen, content_media: media, role: "output")

    service = ClipDownloadService.new(@video_gen)

    # Should not attempt any downloads
    Faraday.expects(:new).never
    service.download_clips!
  end

  test "download_clips! skips when no outputs in metadata" do
    @video_gen.update!(mosaic_metadata: {})

    service = ClipDownloadService.new(@video_gen)
    Faraday.expects(:new).never
    service.download_clips!
  end

  test "download_clips! skips when outputs array is empty" do
    @video_gen.update!(mosaic_metadata: { "outputs" => [] })

    service = ClipDownloadService.new(@video_gen)
    Faraday.expects(:new).never
    service.download_clips!
  end

  # ─── SSRF validation ─────────────────────────────────────

  test "download_clips! rejects non-Mosaic URLs" do
    @video_gen.update!(mosaic_metadata: {
      "outputs" => [{ "video_url" => "https://evil.com/steal.mp4" }]
    })

    service = ClipDownloadService.new(@video_gen)
    service.download_clips!

    # No output sources created
    assert_equal 0, @video_gen.output_sources.count
  end

  test "download_clips! rejects GCS URLs from non-Mosaic buckets" do
    @video_gen.update!(mosaic_metadata: {
      "outputs" => [{ "video_url" => "https://storage.googleapis.com/other-bucket/file.mp4" }]
    })

    service = ClipDownloadService.new(@video_gen)
    service.download_clips!

    assert_equal 0, @video_gen.output_sources.count
  end

  # ─── Download behavior ───────────────────────────────────

  test "download_clips! skips outputs with nil video_url" do
    @video_gen.update!(mosaic_metadata: {
      "outputs" => [{ "video_url" => nil }, { "other_field" => "value" }]
    })

    service = ClipDownloadService.new(@video_gen)
    service.download_clips!

    assert_equal 0, @video_gen.output_sources.count
  end

  test "download_clips! handles HTTP errors gracefully" do
    mock_conn = stub
    mock_response = stub(success?: false, status: 500, headers: {})
    mock_conn.stubs(:get).returns(mock_response)
    Faraday.stubs(:new).returns(mock_conn)

    service = ClipDownloadService.new(@video_gen)
    service.download_clips!

    assert_equal 0, @video_gen.output_sources.count
  end

  test "download_clips! skips tiny responses under 1000 bytes" do
    # Create a mock that streams tiny content
    mock_conn = stub
    mock_response = stub(success?: true, status: 200, headers: { "content-type" => "video/mp4" })

    mock_conn.stubs(:get).with do |url, &block|
      # Simulate on_data callback with tiny data
      if block
        req = stub
        req.stubs(:options).returns(stub)
        req.options.stubs(:on_data=).with(anything)
        block.call(req)
      end
      true
    end.returns(mock_response)

    Faraday.stubs(:new).returns(mock_conn)

    # Stub Tempfile to return a tiny file
    tiny_tempfile = Tempfile.new(["tiny", ".mp4"], binmode: true)
    tiny_tempfile.write("x" * 100)
    tiny_tempfile.rewind
    Tempfile.stubs(:new).returns(tiny_tempfile)

    service = ClipDownloadService.new(@video_gen)
    service.download_clips!

    assert_equal 0, @video_gen.output_sources.count
  ensure
    tiny_tempfile&.close!
  end

  # ─── Expired URL handling ────────────────────────────────

  test "download_and_store returns nil on Faraday::ForbiddenError (expired URL)" do
    service = ClipDownloadService.new(@video_gen)

    Faraday.stubs(:new).raises(Faraday::ForbiddenError)

    result = service.send(:download_and_store, "https://storage.googleapis.com/mosaic-outputs/expired.mp4", 0)

    assert_nil result
  end

  test "download_and_store returns nil on Faraday::ResourceNotFound (expired URL)" do
    service = ClipDownloadService.new(@video_gen)

    Faraday.stubs(:new).raises(Faraday::ResourceNotFound)

    result = service.send(:download_and_store, "https://storage.googleapis.com/mosaic-outputs/missing.mp4", 0)

    assert_nil result
  end

  # ─── Synthetic ContentSource key ─────────────────────────

  test "download_and_store creates ContentSource with stable synthetic URL" do
    service = ClipDownloadService.new(@video_gen)

    # Stub Faraday to raise 404 so we can test source creation without full download
    Faraday.stubs(:new).raises(Faraday::ResourceNotFound)

    service.send(:download_and_store, "https://storage.googleapis.com/mosaic-outputs/clip.mp4", 0)

    source = ContentSource.find_by(source_url: "mosaic://video_gen/#{@video_gen.id}/clip/1")
    assert_not_nil source
    assert_equal "Housing clips - Clip 1", source.title
  end

  test "download_and_store reuses existing ContentSource on resubmit" do
    # Pre-create the source (simulates a previous run)
    stable_url = "mosaic://video_gen/#{@video_gen.id}/clip/1"
    existing = ContentSource.create!(
      source_url: stable_url,
      source_type: :article,
      title: "Old title",
      crawl_status: :crawl_complete
    )

    service = ClipDownloadService.new(@video_gen)
    Faraday.stubs(:new).raises(Faraday::ResourceNotFound)

    service.send(:download_and_store, "https://storage.googleapis.com/mosaic-outputs/clip.mp4", 0)

    # Should reuse, not duplicate
    assert_equal 1, ContentSource.where(source_url: stable_url).count
  end

  # ─── Sentry reporting ────────────────────────────────────

  test "download_clips! reports unexpected errors to Sentry" do
    @video_gen.update!(mosaic_metadata: {
      "outputs" => [{ "video_url" => "https://storage.googleapis.com/mosaic-outputs/clip.mp4" }]
    })

    MosaicApiService.stubs(:validate_mosaic_url!)
    Faraday.stubs(:new).raises(RuntimeError.new("unexpected"))

    Sentry.expects(:capture_exception).once

    service = ClipDownloadService.new(@video_gen)
    service.download_clips!
  end
end
