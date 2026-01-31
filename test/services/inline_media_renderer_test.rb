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
    assert_includes result, "&lt;script&gt;"
  end

  # ─────────────────────────────────────────────────────────
  # Image rendering
  # ─────────────────────────────────────────────────────────

  test "render_image returns empty for no URL" do
    media = stub(public_url: nil, extracted_text: nil, visual_description: nil)

    result = InlineMediaRenderer.render_image(media, "")

    assert_equal "", result
  end

  test "render_image includes figure and img tags" do
    media = stub(
      public_url: "https://example.com/image.jpg",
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
      public_url: "https://example.com/image.jpg",
      extracted_text: "OCR extracted text",
      visual_description: "Visual description"
    )

    result = InlineMediaRenderer.render_image(media, "")

    assert_includes result, 'alt="OCR extracted text"'
    refute_includes result, "Visual description"
  end

  test "render_image falls back to visual_description for alt" do
    media = stub(
      public_url: "https://example.com/image.jpg",
      extracted_text: "",
      visual_description: "A beautiful sunset"
    )

    result = InlineMediaRenderer.render_image(media, "")

    assert_includes result, 'alt="A beautiful sunset"'
  end

  test "render_image uses default alt when no description" do
    media = stub(
      public_url: "https://example.com/image.jpg",
      extracted_text: "",
      visual_description: ""
    )

    result = InlineMediaRenderer.render_image(media, "")

    assert_includes result, 'alt="Image"'
  end

  test "render_image includes caption HTML" do
    media = stub(
      public_url: "https://example.com/image.jpg",
      extracted_text: nil,
      visual_description: nil
    )
    caption = "<figcaption>Test caption</figcaption>"

    result = InlineMediaRenderer.render_image(media, caption)

    assert_includes result, "Test caption"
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
      thumbnail: nil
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
      thumbnail: thumbnail
    )

    result = InlineMediaRenderer.render_video(media, "")

    assert_includes result, 'poster="https://example.com/thumb.jpg"'
  end

  test "render_video includes caption HTML" do
    media = stub(
      public_url: "https://example.com/video.mp4",
      thumbnail: nil
    )
    caption = "<figcaption>Video caption</figcaption>"

    result = InlineMediaRenderer.render_video(media, caption)

    assert_includes result, "Video caption"
  end

  # ─────────────────────────────────────────────────────────
  # Full render
  # ─────────────────────────────────────────────────────────

  test "render dispatches to render_image for photos" do
    source = stub(source_url: "https://example.com/article")
    media = stub(
      video?: false,
      public_url: "https://example.com/image.jpg",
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
      video?: false,
      public_url: "https://example.com/image.jpg",
      extracted_text: nil,
      visual_description: nil,
      content_source: source,
      metadata: {}
    )

    result = InlineMediaRenderer.render(media, caption: "Custom caption")

    assert_includes result, "Custom caption"
  end
end
