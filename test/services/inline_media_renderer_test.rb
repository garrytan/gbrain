require "test_helper"

class InlineMediaRendererTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Caption building
  # ─────────────────────────────────────────────────────────

  test "build_caption with all components" do
    result = InlineMediaRenderer.build_caption(
      caption: "User caption",
      stored_caption: "Stored caption",
      photo_credit: "Photo: John Doe",
      source_url: "https://example.com/article",
      source_domain: "example.com"
    )

    assert_includes result, "User caption"      # User caption takes precedence
    refute_includes result, "Stored caption"    # Stored caption ignored
    assert_includes result, "Photo: John Doe"
    assert_includes result, "example.com"
    assert_includes result, "<figcaption"
  end

  test "build_caption uses stored caption when no user caption" do
    result = InlineMediaRenderer.build_caption(
      caption: nil,
      stored_caption: "Stored caption text",
      photo_credit: nil,
      source_url: nil,
      source_domain: nil
    )

    assert_includes result, "Stored caption text"
  end

  test "build_caption returns empty for no components" do
    result = InlineMediaRenderer.build_caption(
      caption: nil,
      stored_caption: nil,
      photo_credit: nil,
      source_url: nil,
      source_domain: nil
    )

    assert_equal "", result
  end

  test "build_caption includes source link when domain present" do
    result = InlineMediaRenderer.build_caption(
      caption: nil,
      stored_caption: nil,
      photo_credit: nil,
      source_url: "https://example.com/page",
      source_domain: "example.com"
    )

    assert_includes result, "Source:"
    assert_includes result, 'href="https://example.com/page"'
    assert_includes result, "example.com"
  end

  test "build_caption escapes HTML in caption" do
    result = InlineMediaRenderer.build_caption(
      caption: "<script>alert('xss')</script>",
      stored_caption: nil,
      photo_credit: nil,
      source_url: nil,
      source_domain: nil
    )

    refute_includes result, "<script>"
    # inline_markdown sanitizes (strips) script tags rather than escaping them
    refute_includes result, "&lt;script&gt;"
  end

  # ─────────────────────────────────────────────────────────
  # Image rendering
  # ─────────────────────────────────────────────────────────

  test "render_image returns empty for no URL" do
    media = stub(display_image_url: nil, extracted_text: nil, visual_description: nil)

    result = InlineMediaRenderer.render_image(media, "")

    assert_equal "", result
  end

  test "render_image includes figure and img tags" do
    media = stub(
      display_image_url: "https://example.com/image.jpg",
      extracted_text: nil,
      visual_description: nil
    )

    result = InlineMediaRenderer.render_image(media, "")

    assert_includes result, "<figure"
    assert_includes result, "<img"
    assert_includes result, 'src="https://example.com/image.jpg"'
  end

  test "render_image uses extracted_text for alt" do
    media = stub(
      display_image_url: "https://example.com/image.jpg",
      extracted_text: "OCR extracted text",
      visual_description: "Visual description"
    )

    result = InlineMediaRenderer.render_image(media, "")

    assert_includes result, 'alt="OCR extracted text"'
    refute_includes result, "Visual description"
  end

  test "render_image falls back to visual_description for alt" do
    media = stub(
      display_image_url: "https://example.com/image.jpg",
      extracted_text: "",
      visual_description: "A beautiful sunset"
    )

    result = InlineMediaRenderer.render_image(media, "")

    assert_includes result, 'alt="A beautiful sunset"'
  end

  test "render_image uses default alt when no description" do
    media = stub(
      display_image_url: "https://example.com/image.jpg",
      extracted_text: "",
      visual_description: ""
    )

    result = InlineMediaRenderer.render_image(media, "")

    assert_includes result, 'alt="Image"'
  end

  test "render_image includes caption HTML" do
    media = stub(
      display_image_url: "https://example.com/image.jpg",
      extracted_text: nil,
      visual_description: nil
    )
    caption = "<figcaption>Test caption</figcaption>"

    result = InlineMediaRenderer.render_image(media, caption)

    assert_includes result, "Test caption"
  end

  test "render_image uses display_image_url for optimized images" do
    media = stub(
      display_image_url: "https://cdn.example.com/variants/optimized.jpg",
      extracted_text: nil,
      visual_description: nil
    )

    result = InlineMediaRenderer.render_image(media, "")

    assert_includes result, 'src="https://cdn.example.com/variants/optimized.jpg"'
  end

  # ─────────────────────────────────────────────────────────
  # Video rendering
  # ─────────────────────────────────────────────────────────

  test "render_video returns empty for no URL" do
    media = stub(public_url: nil)

    result = InlineMediaRenderer.render_video(media, "")

    assert_equal "", result
  end

  test "render_video includes video tag" do
    media = stub(
      public_url: "https://example.com/video.mp4",
      thumbnail: nil,
      metadata: nil
    )

    result = InlineMediaRenderer.render_video(media, "")

    assert_includes result, "<video"
    assert_includes result, "<source"
    assert_includes result, 'src="https://example.com/video.mp4"'
    assert_includes result, "controls"
    assert_includes result, "playsinline"
  end

  test "render_video includes poster when thumbnail available" do
    thumbnail = stub(public_url: "https://example.com/thumb.jpg")
    media = stub(
      public_url: "https://example.com/video.mp4",
      thumbnail: thumbnail,
      metadata: { "width" => 1920, "height" => 1080 }
    )

    result = InlineMediaRenderer.render_video(media, "")

    assert_includes result, 'poster="https://example.com/thumb.jpg"'
  end

  test "render_video includes caption HTML" do
    media = stub(
      public_url: "https://example.com/video.mp4",
      thumbnail: nil,
      metadata: nil
    )
    caption = "<figcaption>Video caption</figcaption>"

    result = InlineMediaRenderer.render_video(media, caption)

    assert_includes result, "Video caption"
  end

  test "render_video includes aspect ratio from metadata" do
    media = stub(
      public_url: "https://example.com/video.mp4",
      thumbnail: nil,
      metadata: { "width" => 1920, "height" => 1080 }
    )

    result = InlineMediaRenderer.render_video(media, "")

    assert_includes result, "aspect-ratio: 1920 / 1080"
  end

  # ─────────────────────────────────────────────────────────
  # Broken media guard
  # ─────────────────────────────────────────────────────────

  test "render returns empty for error media with no file attached" do
    attached_file = stub(attached?: false)
    media = stub(
      taken_down?: false,
      status_error?: true,
      attached_file: attached_file
    )

    result = InlineMediaRenderer.render(media)

    assert_equal "", result
  end

  test "render works for duplicate error media with file via original" do
    # Duplicate media delegates attached_file to original, which HAS a file
    attached_file = stub(attached?: true)
    source = stub(source_url: "https://example.com/article")
    media = stub(
      taken_down?: false,
      status_error?: true,
      attached_file: attached_file,
      youtube?: false,
      video?: false,
      display_image_url: "https://cdn.example.com/image.jpg",
      extracted_text: nil,
      visual_description: nil,
      content_source: source,
      metadata: {}
    )

    result = InlineMediaRenderer.render(media)

    assert_includes result, "<img"
    assert_includes result, "cdn.example.com/image.jpg"
  end

  # ─────────────────────────────────────────────────────────
  # Full render
  # ─────────────────────────────────────────────────────────

  test "render dispatches to render_image for photos" do
    source = stub(source_url: "https://example.com/article")
    media = stub(
      taken_down?: false,
      status_error?: false,
      attached_file: stub(attached?: true),
      youtube?: false,
      video?: false,
      display_image_url: "https://example.com/image.jpg",
      extracted_text: nil,
      visual_description: nil,
      content_source: source,
      metadata: {}
    )

    result = InlineMediaRenderer.render(media)

    assert_includes result, "<img"
  end

  test "render dispatches to render_video for videos" do
    source = stub(source_url: "https://example.com/article")
    media = stub(
      taken_down?: false,
      status_error?: false,
      attached_file: stub(attached?: true),
      youtube?: false,
      video?: true,
      public_url: "https://example.com/video.mp4",
      thumbnail: nil,
      content_source: source,
      metadata: {}
    )

    result = InlineMediaRenderer.render(media)

    assert_includes result, "<video"
  end

  test "render passes caption to renderer" do
    source = stub(source_url: "https://example.com/article")
    media = stub(
      taken_down?: false,
      status_error?: false,
      attached_file: stub(attached?: true),
      youtube?: false,
      video?: false,
      display_image_url: "https://example.com/image.jpg",
      extracted_text: nil,
      visual_description: nil,
      content_source: source,
      metadata: {}
    )

    result = InlineMediaRenderer.render(media, caption: "Custom caption")

    assert_includes result, "Custom caption"
  end

  test "render dispatches to render_image with optimized URL for photos" do
    source = stub(source_url: "https://example.com/article")
    media = stub(
      taken_down?: false,
      status_error?: false,
      attached_file: stub(attached?: true),
      youtube?: false,
      video?: false,
      display_image_url: "https://cdn.example.com/variants/web-optimized.jpg",
      extracted_text: nil,
      visual_description: nil,
      content_source: source,
      metadata: {}
    )

    result = InlineMediaRenderer.render(media)

    assert_includes result, "<img"
    assert_includes result, 'src="https://cdn.example.com/variants/web-optimized.jpg"'
  end

  # ─────────────────────────────────────────────────────────
  # YouTube rendering
  # ─────────────────────────────────────────────────────────

  test "render dispatches to render_youtube for youtube media" do
    source = stub(source_url: "https://x.com/user/status/123")
    media = stub(
      taken_down?: false,
      status_error?: false,
      attached_file: stub(attached?: true),
      youtube?: true,
      video?: true,
      source_id: "dQw4w9WgXcQ",
      original_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      content_source: source,
      metadata: { "title" => "Never Gonna Give You Up" }
    )

    result = InlineMediaRenderer.render(media)

    assert_includes result, "<iframe"
    assert_includes result, "youtube.com/embed/dQw4w9WgXcQ"
    assert_includes result, "Never Gonna Give You Up"
  end

  test "render_youtube returns empty for nil video_id" do
    media = stub(source_id: nil, metadata: {}, original_url: nil)

    result = InlineMediaRenderer.render_youtube(media, "")

    assert_equal "", result
  end

  test "render_youtube includes responsive container" do
    media = stub(
      source_id: "abc123",
      original_url: "https://www.youtube.com/watch?v=abc123",
      metadata: { "title" => "Test Video" }
    )

    result = InlineMediaRenderer.render_youtube(media, "")

    assert_includes result, "<figure"
    assert_includes result, "padding-bottom: 56.25%"  # 16:9 aspect ratio
    assert_includes result, "<iframe"
    assert_includes result, "youtube.com/embed/abc123"
    assert_includes result, "allowfullscreen"
  end

  test "render_youtube uses title from metadata" do
    media = stub(
      source_id: "vid123",
      original_url: "https://www.youtube.com/watch?v=vid123",
      metadata: { "title" => "My Video Title" }
    )

    result = InlineMediaRenderer.render_youtube(media, "")

    assert_includes result, 'title="My Video Title"'
    assert_includes result, "My Video Title"  # Also in caption
  end

  test "render_youtube generates caption when none provided" do
    media = stub(
      source_id: "vid456",
      original_url: "https://www.youtube.com/watch?v=vid456",
      metadata: { "title" => "Auto Caption Video" }
    )

    result = InlineMediaRenderer.render_youtube(media, "")

    assert_includes result, "<figcaption"
    assert_includes result, "Auto Caption Video"
    assert_includes result, "Source:"
    assert_includes result, "youtube.com"
  end

  test "render_youtube uses provided caption over auto-generated" do
    media = stub(
      source_id: "vid789",
      original_url: "https://www.youtube.com/watch?v=vid789",
      metadata: { "title" => "Original Title" }
    )
    caption_html = "<figcaption>Custom caption from user</figcaption>"

    result = InlineMediaRenderer.render_youtube(media, caption_html)

    assert_includes result, "Custom caption from user"
    # Should not duplicate the auto-generated caption
    assert_equal 1, result.scan("<figcaption").count
  end

  test "render_youtube escapes video_id" do
    media = stub(
      source_id: "vid<>\"&123",
      original_url: nil,
      metadata: {}
    )

    result = InlineMediaRenderer.render_youtube(media, "")

    refute_includes result, "vid<>"
    assert_includes result, "vid&lt;&gt;"
  end

  test "render_youtube handles missing metadata gracefully" do
    media = stub(
      source_id: "xyz789",
      original_url: nil,
      metadata: nil
    )

    result = InlineMediaRenderer.render_youtube(media, "")

    assert_includes result, "<iframe"
    assert_includes result, "youtube.com/embed/xyz789"
    assert_includes result, 'title="YouTube Video"'  # Default title
  end

  # ─────────────────────────────────────────────────────────
  # Takedown guard
  # ─────────────────────────────────────────────────────────

  test "render returns empty string for taken-down media" do
    source = content_sources(:garry_tweet)
    media = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/taken-down.jpg",
      content_hash: "td_renderer_hash_001",
      processing_status: :complete
    )
    media.takedown!

    # Need unscoped to get the taken-down record
    media = ContentMedia.unscoped.find(media.id)
    result = InlineMediaRenderer.render(media)

    assert_equal "", result
  end
end
