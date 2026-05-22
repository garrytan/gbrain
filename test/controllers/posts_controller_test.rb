require "test_helper"

class PostsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @regular = users(:regular_user)
    @old_post = Post.create!(
      title: "Old Post",
      status: "published",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_post = Post.create!(
      title: "New Post",
      status: "published",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )
  end

  test "index returns posts in newest_first order" do
    get posts_path

    assert_response :success

    # Check that new post appears before old post in the response body
    new_post_position = response.body.index(@new_post.title)
    old_post_position = response.body.index(@old_post.title)

    assert_not_nil new_post_position, "New post should appear in response"
    assert_not_nil old_post_position, "Old post should appear in response"
    assert new_post_position < old_post_position, "Newer post should appear before older post"
  end

  test "index only shows published posts" do
    draft = Post.create!(
      title: "Draft Post Should Not Show",
      status: "draft",
      visibility: "public",
      author: @admin
    )

    get posts_path

    assert_response :success
    assert_no_match(/Draft Post Should Not Show/, response.body)
  end

  test "index does not show hidden posts" do
    hidden = Post.create!(
      title: "Hidden Post Should Not Show In Index",
      status: "hidden",
      visibility: "public",
      author: @admin
    )

    get posts_path

    assert_response :success
    assert_no_match(/Hidden Post Should Not Show In Index/, response.body)
  end

  test "index with channel filter returns success" do
    channel = channels(:housing)
    @new_post.channels << channel

    get posts_path(channel: channel.name)
    assert_response :success
    assert_match @new_post.title, response.body
  end

  test "index with channel filter only shows posts in that channel" do
    housing = channels(:housing)
    safety = channels(:public_safety)
    @new_post.channels << housing
    @old_post.channels << safety

    get posts_path(channel: housing.name)
    assert_response :success
    assert_match @new_post.title, response.body
    assert_no_match(/#{Regexp.escape(@old_post.title)}/, response.body)
  end

  test "index with channel filter preserves newest_first ordering" do
    channel = channels(:housing)
    @old_post.channels << channel
    @new_post.channels << channel

    get posts_path(channel: channel.name)
    assert_response :success

    new_pos = response.body.index(@new_post.title)
    old_pos = response.body.index(@old_post.title)
    assert_not_nil new_pos
    assert_not_nil old_pos
    assert new_pos < old_pos, "Newer post should appear before older post with channel filter"
  end

  test "show allows viewing hidden post by direct URL" do
    hidden = Post.create!(
      title: "Hidden Post Viewable By URL",
      status: "hidden",
      visibility: "public",
      author: @admin
    )

    get post_path(hidden.slug)
    assert_response :success
    assert_match hidden.title, response.body
  end

  # Permaslug tests
  test "show finds post by primary slug" do
    get post_path(@new_post.slug)

    assert_response :success
    assert_match @new_post.title, response.body
  end

  test "show redirects old permaslug to primary slug with 301" do
    post = Post.create!(
      title: "Original Title For Redirect",
      status: "published",
      visibility: "public",
      author: @admin
    )
    old_slug = post.slug  # Callback created this

    # Change slug manually (simulates admin changing slug)
    new_slug = "new-slug-#{SecureRandom.hex(4)}"
    post.update_slug!(new_slug)

    # Old URL should redirect permanently to new slug
    get post_path(old_slug)
    assert_response :moved_permanently
    assert_redirected_to post_path(new_slug)

    # Follow redirect
    follow_redirect!
    assert_response :success
    assert_match post.title, response.body

    # New URL should load directly (no redirect)
    get post_path(new_slug)
    assert_response :success
    assert_match post.title, response.body
  end

  test "show returns 404 for non-existent slug" do
    get post_path("non-existent-slug-#{SecureRandom.hex(8)}")
    assert_response :not_found
  end

  test "show returns 404 for draft post as guest" do
    draft = Post.create!(
      title: "Draft Post",
      status: "draft",
      visibility: "public",
      author: @admin
    )

    get post_path(draft.slug)
    assert_response :not_found
  end

  test "show allows admin to view draft post" do
    sign_in_as(@admin)

    draft = Post.create!(
      title: "Draft Post For Admin",
      status: "draft",
      visibility: "public",
      author: @admin
    )

    get post_path(draft.slug)
    assert_response :success
    assert_match draft.title, response.body
  end

  test "show allows any user to view all published posts" do
    published_post = Post.create!(
      title: "Public Post For Everyone",
      status: "published",
      visibility: "public",
      author: @admin
    )

    get post_path(published_post.slug)
    assert_response :success
    assert_match published_post.title, response.body
  end

  # ─────────────────────────────────────────────────────────
  # Stale draft-review-link flash hook (?from_review=1)
  # ─────────────────────────────────────────────────────────

  test "show surfaces flash notice when arriving with from_review=1" do
    get post_path(@new_post.slug, from_review: 1)
    assert_response :success
    assert_match(/published since you got the review link/i, response.body)
  end

  test "show does not surface the review flash without from_review param" do
    get post_path(@new_post.slug)
    assert_response :success
    assert_no_match(/published since you got the review link/i, response.body)
  end

  test "show preserves from_review across the canonical-slug 301 redirect" do
    post = Post.create!(
      title: "From Review Preserves Across Slug Redirect",
      status: "published",
      visibility: "public",
      author: @admin
    )
    old_slug = post.slug
    new_slug = "preserved-#{SecureRandom.hex(4)}"
    post.update_slug!(new_slug)

    get post_path(old_slug, from_review: 1)
    assert_response :moved_permanently
    assert_redirected_to post_path(new_slug, from_review: "1")

    follow_redirect!
    assert_response :success
    assert_match(/published since you got the review link/i, response.body)
  end

  # ─────────────────────────────────────────────────────────
  # Image Performance (LCP optimization)
  # ─────────────────────────────────────────────────────────

  test "index renders post card images with lazy loading" do
    source = ContentSource.create!(source_url: "https://example.com/test", source_type: "article", title: "Test")
    media = ContentMedia.create!(content_source: source, media_type: "photo", source_id: SecureRandom.uuid)
    ContentMedia.any_instance.stubs(:display_image_url).returns("https://cdn.example.com/test.jpg")
    ContentMedia.any_instance.stubs(:card_url).returns("https://cdn.example.com/test-card.jpg")
    ContentMedia.any_instance.stubs(:web_url).returns("https://cdn.example.com/test-web.jpg")
    @new_post.update!(featured_content_media: media)

    get posts_path
    assert_response :success
    assert_match(/loading="lazy"/, response.body)
    assert_match(/decoding="async"/, response.body)
  end

  test "show renders hero image with fetchpriority high" do
    source = ContentSource.create!(source_url: "https://example.com/hero", source_type: "article", title: "Hero")
    media = ContentMedia.create!(content_source: source, media_type: "photo", source_id: SecureRandom.uuid)
    ContentMedia.any_instance.stubs(:display_image_url).returns("https://cdn.example.com/hero.jpg")
    ContentMedia.any_instance.stubs(:public_url).returns("https://cdn.example.com/hero.jpg")
    ContentMedia.any_instance.stubs(:web_url).returns("https://cdn.example.com/hero-web.jpg")
    @new_post.update!(featured_content_media: media)

    get post_path(@new_post.slug)
    assert_response :success
    assert_match(/fetchpriority="high"/, response.body)
    assert_match(/rel="preload" as="image"/, response.body)
  end

  test "show renders hero image with width and height when metadata has dimensions" do
    source = ContentSource.create!(source_url: "https://example.com/dims", source_type: "article", title: "Dims")
    media = ContentMedia.create!(
      content_source: source, media_type: "photo", source_id: SecureRandom.uuid,
      metadata: { "width" => 1536, "height" => 1024, "source" => "manual_upload" }
    )
    ContentMedia.any_instance.stubs(:display_image_url).returns("https://cdn.example.com/hero.jpg")
    ContentMedia.any_instance.stubs(:public_url).returns("https://cdn.example.com/hero.jpg")
    ContentMedia.any_instance.stubs(:web_url).returns("https://cdn.example.com/hero-web.jpg")
    @new_post.update!(featured_content_media: media)

    get post_path(@new_post.slug)
    assert_response :success
    assert_match(/width="1536"/, response.body)
    assert_match(/height="1024"/, response.body)
  end

  test "show renders hero image without width/height when metadata lacks dimensions" do
    source = ContentSource.create!(source_url: "https://example.com/nodims", source_type: "article", title: "NoDims")
    media = ContentMedia.create!(
      content_source: source, media_type: "photo", source_id: SecureRandom.uuid,
      metadata: { "source" => "recursive_ingestion", "og_image" => true }
    )
    ContentMedia.any_instance.stubs(:display_image_url).returns("https://cdn.example.com/hero.jpg")
    ContentMedia.any_instance.stubs(:public_url).returns("https://cdn.example.com/hero.jpg")
    ContentMedia.any_instance.stubs(:web_url).returns("https://cdn.example.com/hero-web.jpg")
    @new_post.update!(featured_content_media: media)

    get post_path(@new_post.slug)
    assert_response :success
    # Hero image should still render, just without explicit dimensions
    assert_match(/fetchpriority="high"/, response.body)
    hero_img = response.body[/(<img[^>]*fetchpriority="high"[^>]*>)/m, 1]
    assert hero_img, "Expected a hero image with fetchpriority=high"
    assert_no_match(/width="[0-9]+"/, hero_img)
    assert_no_match(/height="[0-9]+"/, hero_img)
  end

  # ─────────────────────────────────────────────────────────
  # Show Page Caching
  # ─────────────────────────────────────────────────────────

  test "anonymous show page populates cache" do
    with_caching do
      cache_key = Post.show_cache_key(@new_post.slug)
      assert_nil Rails.cache.read(cache_key)

      get post_path(@new_post.slug)
      assert_response :success

      cached = Rails.cache.read(cache_key)
      assert_not_nil cached, "Show page cache should be populated after anonymous visit"
      assert_includes cached, @new_post.title
      # Comments section is rendered outside cache
      assert_not_includes cached, "comments_list", "Comments should not be in cached content"
    end
  end

  test "second anonymous show page serves from cache with fewer queries" do
    with_caching do
      # First request: cache miss
      get post_path(@new_post.slug)
      assert_response :success

      # Second request: cache hit (post content cached, comments loaded fresh)
      queries_on_hit = count_queries { get post_path(@new_post.slug) }
      assert_response :success

      # Cache hit: post lookup + comments queries (content cached)
      assert queries_on_hit <= 7, "Cache hit should run <= 7 queries, got #{queries_on_hit}"
    end
  end

  test "authenticated non-admin show page uses cache" do
    with_caching do
      # Populate cache
      get post_path(@new_post.slug)
      assert_response :success

      # Non-admin authenticated request should use cache
      sign_in_as(@regular)
      queries_on_hit = count_queries { get post_path(@new_post.slug) }
      assert_response :success
      assert_match @new_post.title, response.body

      # Should use cached content (post lookup + comments + auth overhead)
      # Auth adds ~3 queries vs anonymous: session, user, membership (member? check)
      # Feature flags add ~2-3 queries (show_political_ai, show_action_groups checked in navbar)
      # Avatar eager-load adds ~2 queries (active_storage_attachments + active_storage_blobs)
      assert queries_on_hit <= 17, "Non-admin auth should use cache, got #{queries_on_hit} queries"
    end
  end

  test "admin show page bypasses cache" do
    with_caching do
      # Populate cache
      get post_path(@new_post.slug)
      assert_response :success

      # Admin request should bypass cache (needs admin bar)
      sign_in_as(@admin)
      get post_path(@new_post.slug)
      assert_response :success
      assert_match @new_post.title, response.body
    end
  end

  test "old slug redirect does not interact with cache" do
    with_caching do
      rpost = Post.create!(
        title: "Cache Redirect Test",
        status: "published",
        visibility: "public",
        author: @admin
      )
      old_slug = rpost.slug
      new_slug = "cache-redirect-new-#{SecureRandom.hex(4)}"
      rpost.update_slug!(new_slug)

      # Old slug should 301 redirect, not cache anything
      get post_path(old_slug)
      assert_response :moved_permanently

      # No cache entry for old slug
      assert_nil Rails.cache.read(Post.show_cache_key(old_slug))
    end
  end

  # ─────────────────────────────────────────────────────────
  # Admin Engagement Card
  # ─────────────────────────────────────────────────────────

  test "admin sees engagement card on post show" do
    sign_in_as(@admin)
    ArticleView.create!(user: @regular, post: @new_post, duration_seconds: 180, visited_at: 1.day.ago)

    get post_path(@new_post.slug)
    assert_response :success
    assert_select "section h3", text: /Engagement/i
    assert_select "table" # reader table
  end

  test "non-admin does not see engagement card" do
    sign_in_as(@regular)
    ArticleView.create!(user: @regular, post: @new_post, duration_seconds: 180, visited_at: 1.day.ago)

    get post_path(@new_post.slug)
    assert_response :success
    assert_select "section h3", text: /Engagement/i, count: 0
  end

  test "anonymous does not see engagement card" do
    ArticleView.create!(user: @regular, post: @new_post, duration_seconds: 180, visited_at: 1.day.ago)

    get post_path(@new_post.slug)
    assert_response :success
    assert_select "section h3", text: /Engagement/i, count: 0
  end

  test "engagement card shows reader name and duration" do
    sign_in_as(@admin)
    ArticleView.create!(user: @regular, post: @new_post, duration_seconds: 252, visited_at: Time.current)

    get post_path(@new_post.slug)
    assert_response :success
    assert_match(@regular.display_name || @regular.email_address, response.body)
    assert_match "4:12", response.body # 252 seconds = 4:12
  end

  test "engagement stats compute correctly with multiple views" do
    sign_in_as(@admin)
    other_user = users(:verified_user)

    # User A: two views (unique_readers should count as 1)
    ArticleView.create!(user: @regular, post: @new_post, duration_seconds: 120, visited_at: 1.day.ago)
    ArticleView.create!(user: @regular, post: @new_post, duration_seconds: 45, visited_at: 1.hour.ago)

    # User B: one view, 30s (not fully_read — under 60s threshold)
    ArticleView.create!(user: other_user, post: @new_post, duration_seconds: 30, visited_at: 2.hours.ago)

    get post_path(@new_post.slug)
    assert_response :success

    stats = @controller.instance_variable_get(:@engagement_stats)
    assert_equal 2, stats[:unique_readers], "Should count 2 unique readers"
    assert_equal 1, stats[:engaged_readers],
      "Only regular_user has a view >= 60s; .distinct ensures they're counted once despite having two views"
  end

  # ─────────────────────────────────────────────────────────
  # RSS Feed
  # ─────────────────────────────────────────────────────────

  test "feed returns RSS with published posts" do
    get feed_posts_path(format: :rss)

    assert_response :success
    assert_equal "application/rss+xml; charset=utf-8", response.content_type
    assert_includes response.body, @new_post.title
    assert_includes response.body, @old_post.title
  end

  test "feed title and description are outlet-aware (not hardcoded GL)" do
    # On GL host the feed uses GL's outlet name + tagline.
    host! Outlets::GarrysList.host
    get feed_posts_path(format: :rss)
    assert_response :success
    assert_includes response.body, "<title>#{Outlets::GarrysList.site_name}</title>"
    assert_includes response.body, "<description>#{Outlets::GarrysList.tagline}</description>"
  end

  test "feed renders Root Access branding on the RA host" do
    host! Outlets::RootAccess.host
    get feed_posts_path(format: :rss)
    assert_response :success
    assert_includes response.body, "<title>#{Outlets::RootAccess.site_name}</title>"
    assert_includes response.body, "<description>#{Outlets::RootAccess.tagline}</description>"
    # No GL branding leaking into RA's feed.
    refute_includes response.body, "Civic engagement for the Bay Area"
  end

  test "feed excludes draft and hidden posts" do
    Post.create!(title: "Draft Invisible", status: "draft", visibility: "public", author: @admin)
    Post.create!(title: "Hidden Invisible", status: "hidden", visibility: "public", author: @admin)

    get feed_posts_path(format: :rss)

    assert_response :success
    assert_not_includes response.body, "Draft Invisible"
    assert_not_includes response.body, "Hidden Invisible"
  end

  test "feed includes post URLs as guids" do
    get feed_posts_path(format: :rss)

    assert_response :success
    assert_includes response.body, post_url(@new_post)
  end

  test "feed does not N+1 on permaslugs" do
    # Create enough posts to detect N+1 — if eager loading is missing,
    # query count will scale linearly with post count
    5.times { |i| Post.create!(title: "Feed N+1 Post #{i}", status: "published", visibility: "public", author: @admin) }

    queries = count_queries { get feed_posts_path(format: :rss) }
    assert_response :success

    # With eager loading: ~3 queries (posts + authors + permaslugs)
    # Without eager loading: 3 + 2*N queries (permaslug per post_url call)
    assert queries <= 8, "Feed generated #{queries} queries — likely N+1 on permaslugs"
  end

  test "feed serves from cache on second request" do
    with_caching do
      Rails.cache.delete(Post::FEED_CACHE_KEY)

      get feed_posts_path(format: :rss)
      assert_response :success
      assert_includes response.body, @new_post.title

      # Second request should hit cache — near-zero queries
      queries = count_queries { get feed_posts_path(format: :rss) }
      assert_response :success
      assert queries <= 2, "Cached feed should use minimal queries, got #{queries}"
    end
  end

  test "feed cache is invalidated when post is published" do
    with_caching do
      Rails.cache.delete(Post::FEED_CACHE_KEY)

      get feed_posts_path(format: :rss)
      assert_response :success
      assert_not_includes response.body, "Brand New Published"

      Post.create!(title: "Brand New Published", status: "published", visibility: "public", author: @admin)

      get feed_posts_path(format: :rss)
      assert_response :success
      assert_includes response.body, "Brand New Published"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Draft Overall Comments (admin-only)
  # ─────────────────────────────────────────────────────────

  test "admin viewing draft post sees overall draft comments" do
    sign_in_as(@admin)

    draft = posts(:draft_post)
    DraftComment.create!(post: draft, user: users(:verified_user), body: "Overall feedback here", highlighted_text: nil)

    get post_path(draft.slug)
    assert_response :success
    assert_includes response.body, "Overall Reviewer Comments"
    assert_includes response.body, "Overall feedback here"
  end

  test "admin viewing published post does not see draft comments" do
    sign_in_as(@admin)

    DraftComment.create!(post: @new_post, user: users(:verified_user), body: "Stale overall comment", highlighted_text: nil)

    get post_path(@new_post.slug)
    assert_response :success
    assert_not_includes response.body, "Overall Reviewer Comments"
  end

  test "non-admin does not see draft overall comments" do
    sign_in_as(@regular)

    draft = posts(:draft_post)
    DraftComment.create!(post: draft, user: users(:verified_user), body: "Secret reviewer note", highlighted_text: nil)

    # Non-admins get 404 for draft posts
    get post_path(draft.slug)
    assert_response :not_found
  end

  test "feed includes tldr as description" do
    post_with_tldr = Post.create!(
      title: "Post With TLDR",
      status: "published",
      visibility: "public",
      author: @admin,
      structured_content: { "tldr" => "This is the summary for RSS" }
    )

    get feed_posts_path(format: :rss)

    assert_response :success
    assert_includes response.body, "This is the summary for RSS"
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
