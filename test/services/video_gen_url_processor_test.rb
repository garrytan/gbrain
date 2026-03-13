# frozen_string_literal: true

require "test_helper"

class VideoGenUrlProcessorTest < ActiveSupport::TestCase
  setup do
    @user = users(:one)
    @video_gen = VideoGen.create!(
      topic: "Housing policy",
      instructions: "Analyze these videos",
      created_by: @user,
      source_urls: []
    )
    @content_source = content_sources(:garry_tweet)
  end

  test "process_urls! with no URLs is a no-op" do
    processor = VideoGenUrlProcessor.new(@video_gen, verbose: false)
    processor.process_urls!

    assert_equal 0, @video_gen.input_media.count
  end

  test "process_urls! processes YouTube URLs via UrlContentFetcher" do
    @video_gen.update!(source_urls: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"])

    # Create a mock source with video media
    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "youtube",
      position: 0,
      source_id: "dQw4w9WgXcQ"
    )

    UrlContentFetcher.stubs(:fetch).returns(@content_source)
    @content_source.stubs(:content_media).returns(ContentMedia.where(id: media.id))

    processor = VideoGenUrlProcessor.new(@video_gen, verbose: false)
    processor.process_urls!

    assert_equal 1, @video_gen.video_gen_sources.where(role: "input").count
    assert_includes @video_gen.input_media.pluck(:id), media.id
  end

  test "process_urls! skips article URLs" do
    @video_gen.update!(source_urls: ["https://example.com/some-article"])

    processor = VideoGenUrlProcessor.new(@video_gen, verbose: false)
    processor.process_urls!

    assert_equal 0, @video_gen.input_media.count
  end

  test "process_urls! skips PDF URLs" do
    @video_gen.update!(source_urls: ["https://example.com/report.pdf"])

    processor = VideoGenUrlProcessor.new(@video_gen, verbose: false)
    processor.process_urls!

    assert_equal 0, @video_gen.input_media.count
  end

  test "process_urls! handles errors gracefully" do
    @video_gen.update!(source_urls: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"])

    UrlContentFetcher.stubs(:fetch).raises(StandardError.new("API timeout"))

    processor = VideoGenUrlProcessor.new(@video_gen, verbose: false)

    # Should not raise
    assert_nothing_raised do
      processor.process_urls!
    end
  end

  test "process_urls! does not create duplicate input links" do
    @video_gen.update!(source_urls: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"])

    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "youtube",
      position: 0,
      source_id: "dedup_test"
    )

    # Pre-link the media
    VideoGenSource.create!(
      video_gen: @video_gen,
      content_media: media,
      content_source: @content_source,
      role: "input"
    )

    UrlContentFetcher.stubs(:fetch).returns(@content_source)
    @content_source.stubs(:content_media).returns(ContentMedia.where(id: media.id))

    processor = VideoGenUrlProcessor.new(@video_gen, verbose: false)
    processor.process_urls!

    # Should still be 1, not 2
    assert_equal 1, @video_gen.video_gen_sources.where(role: "input").count
  end

  test "process_url processes social media URLs" do
    @video_gen.update!(source_urls: ["https://www.tiktok.com/@user/video/7234567890123456789"])

    media = ContentMedia.create!(
      content_source: @content_source,
      media_type: "video",
      position: 0,
      source_id: "tiktok_test"
    )

    UrlContentFetcher.stubs(:fetch).returns(@content_source)
    @content_source.stubs(:content_media).returns(
      ContentMedia.where(id: media.id, media_type: "video")
    )

    processor = VideoGenUrlProcessor.new(@video_gen, verbose: false)
    processor.process_urls!

    assert_equal 1, @video_gen.video_gen_sources.where(role: "input").count
  end

  test "includes UrlRoutingConcern" do
    processor = VideoGenUrlProcessor.new(@video_gen, verbose: false)
    assert_respond_to processor, :detect_url_type
  end
end
