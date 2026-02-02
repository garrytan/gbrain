# frozen_string_literal: true

require "test_helper"

class MediaJsonFormatterTest < ActiveSupport::TestCase
  def setup
    @tweet_source = content_sources(:garry_tweet)
    @article_source = content_sources(:growsf_article)
  end

  test "builds JSON with required base fields" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg"
    )

    result = MediaJsonFormatter.build(media)

    assert result.is_a?(Hash)
    assert_equal media.id, result[:id]
    assert_equal "photo", result[:type]
  end

  test "labels video types correctly" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "video",
      original_url: "https://video.twimg.com/test.mp4"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "video", result[:type]
  end

  test "labels youtube type as video" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "youtube",
      original_url: "https://www.youtube.com/watch?v=test123"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "video", result[:type]
  end

  test "includes tweet source context" do
    @tweet_source.update!(
      metadata: { "author_username" => "garrytan", "author_name" => "Garry Tan" }
    )

    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "tweet", result[:source_type]
    assert_equal "garrytan", result[:tweet_author]
    assert_equal "Garry Tan", result[:author_name]
    assert_includes result[:tweet_text], "Building the future"
  end

  test "includes article source context" do
    media = ContentMedia.create!(
      content_source: @article_source,
      media_type: "photo",
      original_url: "https://growsf.org/images/housing.jpg"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "article", result[:source_type]
    assert_equal "Housing Wins in SF", result[:article_title]
  end

  test "includes visual description for photos" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg",
      visual_description: "A photo of San Francisco skyline at sunset"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "A photo of San Francisco skyline at sunset", result[:visual_description]
  end

  test "includes transcript for videos" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "video",
      original_url: "https://video.twimg.com/test.mp4",
      extracted_text: "This is the video transcript"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "This is the video transcript", result[:transcript]
  end

  test "includes OCR text for photos" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg",
      extracted_text: "Text from image OCR"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "Text from image OCR", result[:ocr_text]
  end

  test "extracts speaker from tweet with colon pattern" do
    @tweet_source.update!(raw_content: "Regent Sures: We need to reconsider the SAT policy")

    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "Regent Sures", result[:speaker_subject]
  end

  test "extracts speaker from tweet with action verb pattern" do
    @tweet_source.update!(raw_content: "Janet Napolitano says the university will appeal")

    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg"
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "Janet Napolitano", result[:speaker_subject]
  end

  test "calculates size label for large images" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg",
      metadata: { "width" => 1920, "height" => 1080 }
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "LARGE", result[:size]
  end

  test "calculates size label for medium images" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg",
      metadata: { "width" => 800, "height" => 600 }
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "medium", result[:size]
  end

  test "calculates size label for small images" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg",
      metadata: { "width" => 300, "height" => 200 }
    )

    result = MediaJsonFormatter.build(media)

    assert_equal "small", result[:size]
  end

  test "build_catalog formats collection as JSON" do
    media1 = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test1.jpg"
    )

    media2 = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "video",
      original_url: "https://video.twimg.com/test2.mp4"
    )

    result = MediaJsonFormatter.build_catalog([media1, media2])

    assert result.is_a?(String)
    parsed = JSON.parse(result)
    assert_equal 2, parsed.length
    assert_equal "photo", parsed[0]["type"]
    assert_equal "video", parsed[1]["type"]
  end

  test "build_catalog returns empty array for empty collection" do
    result = MediaJsonFormatter.build_catalog([])

    assert_equal "[]", result
  end

  test "compacts nil values from result" do
    media = ContentMedia.create!(
      content_source: @tweet_source,
      media_type: "photo",
      original_url: "https://pbs.twimg.com/media/test.jpg"
      # No visual_description, extracted_text, or metadata
    )

    result = MediaJsonFormatter.build(media)

    # Should not include nil values
    assert_not result.key?(:visual_description)
    assert_not result.key?(:transcript)
    assert_not result.key?(:ocr_text)
  end
end
