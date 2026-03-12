require "test_helper"

class SocialMediaEmbedRendererTest < ActiveSupport::TestCase
  # === Native embed for Instagram ===

  test "renders Instagram native embed blockquote" do
    html = SocialMediaEmbedRenderer.render(
      "https://www.instagram.com/p/CxR7pNbO3Kw/",
      platform: :instagram
    )

    assert_includes html, "instagram-media"
    assert_includes html, 'data-instgrm-permalink="https://www.instagram.com/p/CxR7pNbO3Kw/"'
    assert_includes html, "View this post on Instagram"
    assert_includes html, "not-prose"
  end

  test "Instagram native embed ignores ContentSource data" do
    source = ContentSource.create!(
      source_url: "https://www.instagram.com/p/CxR7pNbO3Kw/",
      source_type: :instagram_post,
      raw_content: "This caption should not appear",
      crawl_status: :crawl_complete,
      metadata: { "author_name" => "garrytan", "platform" => "instagram" }
    )

    html = SocialMediaEmbedRenderer.render(
      "https://www.instagram.com/p/CxR7pNbO3Kw/",
      platform: :instagram,
      preloaded_source: source
    )

    assert_includes html, "instagram-media"
    refute_includes html, "This caption should not appear"
  end

  # === Native embed for TikTok ===

  test "renders TikTok native embed blockquote" do
    html = SocialMediaEmbedRenderer.render(
      "https://www.tiktok.com/@garrytan/video/7312345678901234567",
      platform: :tiktok
    )

    assert_includes html, "tiktok-embed"
    assert_includes html, 'data-video-id="7312345678901234567"'
    assert_includes html, "View on TikTok"
    assert_includes html, "not-prose"
  end

  test "TikTok short URL omits data-video-id (shortcode is not a numeric ID)" do
    html = SocialMediaEmbedRenderer.render(
      "https://vm.tiktok.com/ZMrY8Kn3X/",
      platform: :tiktok
    )

    assert_includes html, "tiktok-embed"
    assert_includes html, 'cite="https://vm.tiktok.com/ZMrY8Kn3X/"'
    refute_includes html, "data-video-id"
    assert_includes html, "View on TikTok"
  end

  test "TikTok native embed works without ContentSource" do
    html = SocialMediaEmbedRenderer.render(
      "https://www.tiktok.com/@someone/video/7604354907818123456",
      platform: :tiktok,
      preloaded_source: nil
    )

    assert_includes html, "tiktok-embed"
    assert_includes html, 'data-video-id="7604354907818123456"'
  end

  # === Native embed for Threads ===

  test "renders Threads native embed blockquote" do
    html = SocialMediaEmbedRenderer.render(
      "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw",
      platform: :threads
    )

    assert_includes html, "text-post-media"
    # URL preserved with full path (embed.js needs /@user/post/ format)
    assert_includes html, 'data-text-post-permalink="https://www.threads.net/@garrytan/post/CxR7pNbO3Kw"'
    assert_includes html, "View on Threads"
    assert_includes html, "not-prose"
  end

  test "renders Threads embed with threads.com URL domain-swapped to threads.net" do
    html = SocialMediaEmbedRenderer.render(
      "https://www.threads.com/@zuck/post/DVrwsE5EdSz",
      platform: :threads
    )

    # threads.com swapped to threads.net, full path preserved
    assert_includes html, 'data-text-post-permalink="https://www.threads.net/@zuck/post/DVrwsE5EdSz"'
    refute_includes html, "threads.com"
  end

  test "strips query params from Threads permalink for embed.js compatibility" do
    html = SocialMediaEmbedRenderer.render(
      "https://www.threads.com/@zuck/post/DVrwsE5EdSz?xmt=AQF0Nfygtfza&foo=bar",
      platform: :threads
    )

    # Query params stripped, domain swapped
    assert_includes html, 'data-text-post-permalink="https://www.threads.net/@zuck/post/DVrwsE5EdSz"'
    refute_includes html, "xmt="
    refute_includes html, "foo=bar"
  end

  # === Left alignment (not centered) ===

  test "all native embeds are left-aligned" do
    urls = {
      instagram: "https://www.instagram.com/p/CxR7pNbO3Kw/",
      tiktok: "https://www.tiktok.com/@garrytan/video/7312345678901234567",
      threads: "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw"
    }

    urls.each do |platform, url|
      html = SocialMediaEmbedRenderer.render(url, platform: platform)
      assert_includes html, "margin: 32px 0;", "#{platform} embed should be left-aligned (margin: 32px 0)"
      refute_includes html, "margin: 32px auto", "#{platform} embed should NOT be centered"
    end
  end

  # === Platform config ===

  test "has config for all three platforms" do
    assert SocialMediaEmbedRenderer::PLATFORM_CONFIG.key?(:instagram)
    assert SocialMediaEmbedRenderer::PLATFORM_CONFIG.key?(:tiktok)
    assert SocialMediaEmbedRenderer::PLATFORM_CONFIG.key?(:threads)
  end

  test "returns nil for unknown platform" do
    html = SocialMediaEmbedRenderer.render("https://example.com", platform: :facebook)
    assert_nil html
  end

  # === HTML escaping ===

  test "native embed escapes URL in Instagram blockquote" do
    url = 'https://www.instagram.com/p/CxR7pNb"O3Kw/'
    html = SocialMediaEmbedRenderer.render(url, platform: :instagram)

    assert_includes html, "instagram-media"
    refute_includes html, '"O3Kw'
  end

  test "native embed escapes URL in TikTok blockquote" do
    url = 'https://www.tiktok.com/@user/video/7312345678901234567"bad'
    html = SocialMediaEmbedRenderer.render(url, platform: :tiktok)

    assert_includes html, "tiktok-embed"
    refute_includes html, '"bad'
  end

  test "native embed escapes URL in Threads blockquote" do
    url = 'https://www.threads.net/@user/post/CxR7"pNb'
    html = SocialMediaEmbedRenderer.render(url, platform: :threads)

    assert_includes html, "text-post-media"
    refute_includes html, '"pNb'
  end
end
