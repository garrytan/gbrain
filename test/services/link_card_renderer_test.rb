require "test_helper"

class LinkCardRendererTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Title extraction from URL
  # ─────────────────────────────────────────────────────────

  test "extract_title_from_url extracts and humanizes path segment" do
    result = LinkCardRenderer.extract_title_from_url("https://example.com/articles/my-great-article")

    assert_equal "My Great Article", result
  end

  test "extract_title_from_url removes file extensions" do
    result = LinkCardRenderer.extract_title_from_url("https://example.com/page.html")

    assert_equal "Page", result
  end

  test "extract_title_from_url returns host for empty path" do
    result = LinkCardRenderer.extract_title_from_url("https://example.com/")

    assert_equal "example.com", result
  end

  test "extract_title_from_url handles underscores" do
    result = LinkCardRenderer.extract_title_from_url("https://example.com/my_cool_page")

    assert_equal "My Cool Page", result
  end

  test "extract_title_from_url truncates long titles" do
    long_path = "this-is-a-very-long-article-title-that-should-be-truncated-because-it-exceeds-sixty-characters"
    result = LinkCardRenderer.extract_title_from_url("https://example.com/#{long_path}")

    assert result.length <= 60
    assert result.end_with?("...")
  end

  test "extract_title_from_url handles invalid URLs gracefully" do
    result = LinkCardRenderer.extract_title_from_url("not a valid url")

    assert_equal "not a valid url", result.truncate(60)
  end

  # ─────────────────────────────────────────────────────────
  # Domain extraction
  # ─────────────────────────────────────────────────────────

  test "extract_domain returns domain without www" do
    result = LinkCardRenderer.extract_domain("https://www.example.com/page")

    assert_equal "example.com", result
  end

  test "extract_domain returns domain for non-www URLs" do
    result = LinkCardRenderer.extract_domain("https://subdomain.example.com/page")

    assert_equal "subdomain.example.com", result
  end

  test "extract_domain handles invalid URLs gracefully" do
    result = LinkCardRenderer.extract_domain("not a url")

    assert_equal "not a url", result
  end

  # ─────────────────────────────────────────────────────────
  # Title cleaning
  # ─────────────────────────────────────────────────────────

  test "clean_title_for_display removes site attribution with pipe" do
    result = LinkCardRenderer.clean_title_for_display("Article Title | GrowSF.org", "growsf.org")

    assert_equal "Article Title", result
  end

  test "clean_title_for_display removes site attribution with dash" do
    # Note: only removes if domain matches - "SF Chronicle" doesn't match "sfchronicle.com"
    result = LinkCardRenderer.clean_title_for_display("Article Title - sfchronicle.com", "sfchronicle.com")

    assert_equal "Article Title", result
  end

  test "clean_title_for_display removes site attribution with em dash" do
    result = LinkCardRenderer.clean_title_for_display("Article Title — Example.com", "example.com")

    assert_equal "Article Title", result
  end

  test "clean_title_for_display removes attribution matching domain TLD" do
    result = LinkCardRenderer.clean_title_for_display("News Story | SomeNews.org")

    assert_equal "News Story", result
  end

  test "clean_title_for_display preserves title without attribution" do
    result = LinkCardRenderer.clean_title_for_display("Just a Title", "example.com")

    assert_equal "Just a Title", result
  end

  test "clean_title_for_display returns blank titles unchanged" do
    assert_nil LinkCardRenderer.clean_title_for_display(nil)
    assert_equal "", LinkCardRenderer.clean_title_for_display("")
  end

  test "clean_title_for_display handles titles with hyphens" do
    result = LinkCardRenderer.clean_title_for_display("The Title - Part 1 - SFGate.com", "sfgate.com")

    assert_equal "The Title - Part 1", result
  end

  # ─────────────────────────────────────────────────────────
  # Card rendering
  # ─────────────────────────────────────────────────────────

  test "render returns link for unknown URL" do
    result = LinkCardRenderer.render("https://unknown-site-#{SecureRandom.hex(8)}.com/article")

    # Should return something (either card or fallback link)
    assert result.present?
  end

  test "render uses ContentSource title when available" do
    source = content_sources(:growsf_article)

    result = LinkCardRenderer.render(source.source_url)

    assert_includes result, source.title
  end

  test "render handles errors gracefully with fallback link" do
    # Stub ApplicationController.render to raise
    ApplicationController.stubs(:render).raises(StandardError.new("Render failed"))

    result = LinkCardRenderer.render("https://example.com/test")

    assert_includes result, "href="
    assert_includes result, "example.com"
  end

  # ─────────────────────────────────────────────────────────
  # Blog post OG images (RAG pointer pattern)
  # ─────────────────────────────────────────────────────────

  test "find_og_image for blog_post uses Post.og_image_url via post_id pointer" do
    # Create a post with featured_content_media
    post = posts(:published_post)
    source = content_sources(:garryslist_housing_post)
    source.update!(metadata: { "post_id" => post.id })

    # Create a ContentMedia for the Post's featured image
    media = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      metadata: {}
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )
    post.update!(featured_content_media: media)

    # The renderer should get the image from Post, not from ContentSource.content_media
    result = LinkCardRenderer.send(:find_og_image, source)

    assert result.present?
    # Should use Post's og_image_url which returns the CDN URL
    assert_equal post.og_image_url, result
  end

  test "find_og_image for blog_post without post_id falls back to content_media" do
    source = content_sources(:unscored_article)
    # This source has source_type: blog_post but no post_id in metadata

    result = LinkCardRenderer.send(:find_og_image, source)

    # Should not crash, returns nil (no media on this source)
    assert_nil result
  end

  test "find_og_image for blog_post with invalid post_id falls back to nil" do
    source = content_sources(:garryslist_housing_post)
    source.update!(metadata: { "post_id" => 999999 })  # Non-existent post

    result = LinkCardRenderer.send(:find_og_image, source)

    # Should not crash, returns nil
    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # OG Image Resolution by Content Type
  # ─────────────────────────────────────────────────────────

  test "find_og_image for tweet returns first photo" do
    source = content_sources(:garry_tweet)

    # Create a photo ContentMedia for this tweet
    media = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      source_id: "tweet_photo_123",
      metadata: {}
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "tweet_photo.jpg",
      content_type: "image/jpeg"
    )

    result = LinkCardRenderer.send(:find_og_image, source)

    assert result.present?
    # Should return a blob URL for the attached file
    assert_match(/rails_blob_url|rails_storage|test_image|tweet_photo/, result.to_s)
  end

  test "find_og_image for article returns og_image media" do
    source = content_sources(:growsf_article)

    # Create a ContentMedia with og_image flag
    media = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      source_id: "article_og_123",
      metadata: { "og_image" => "true" }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "og_image.jpg",
      content_type: "image/jpeg"
    )

    result = LinkCardRenderer.send(:find_og_image, source)

    assert result.present?
  end

  test "find_og_image for article falls back to metadata ogImage" do
    source = ContentSource.create!(
      source_url: "https://example.com/article-with-og-metadata-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Test Article",
      metadata: { "ogImage" => "https://example.com/og-image.jpg" }
    )

    result = LinkCardRenderer.send(:find_og_image, source)

    assert_equal "https://example.com/og-image.jpg", result
  end

  test "find_og_image for youtube returns thumbnail photo" do
    source = content_sources(:housing_debate_video)

    # Create a thumbnail ContentMedia for this YouTube video
    media = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      source_id: "yt_thumb_123",
      metadata: { "youtube_thumbnail" => "true" }
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "youtube_thumb.jpg",
      content_type: "image/jpeg"
    )

    result = LinkCardRenderer.send(:find_og_image, source)

    assert result.present?
  end

  test "find_og_image for pdf without photos returns nil" do
    source = content_sources(:housing_policy_pdf)

    result = LinkCardRenderer.send(:find_og_image, source)

    # PDF typically has no photos, should return nil gracefully
    assert_nil result
  end

  test "find_og_image for nil source returns nil" do
    result = LinkCardRenderer.send(:find_og_image, nil)

    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # Default URL host
  # ─────────────────────────────────────────────────────────

  test "default_url_host returns localhost in development" do
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new("development"))

    result = LinkCardRenderer.default_url_host

    assert_equal "localhost:3000", result
  end

  test "default_url_host returns garryslist.org in production" do
    Rails.stubs(:env).returns(ActiveSupport::StringInquirer.new("production"))

    result = LinkCardRenderer.default_url_host

    assert_equal "garryslist.org", result
  end
end
