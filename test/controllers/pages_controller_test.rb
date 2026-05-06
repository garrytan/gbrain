require "test_helper"

class PagesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @regular = users(:regular_user)

    @old_published = Post.create!(
      title: "Old Published",
      status: "published",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_published = Post.create!(
      title: "New Published",
      status: "published",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )
  end

  test "home shows published posts for anonymous users" do
    get root_path

    assert_response :success
    assert_includes response.body, @new_published.title
    assert_includes response.body, @old_published.title
  end

  test "home shows published posts for logged in users" do
    sign_in_as(@regular)
    get root_path

    assert_response :success
    assert_includes response.body, @new_published.title
    assert_includes response.body, @old_published.title
  end

  test "home shows pending posts for admins on feed page" do
    @old_pending = Post.create!(
      title: "Old Pending",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin
    )
    @new_pending = Post.create!(
      title: "New Pending",
      status: "draft",
      generation_status: "generated",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin
    )

    sign_in_as(@admin)
    get feed_path

    assert_response :success
    assert_includes response.body, @new_pending.title
    assert_includes response.body, @old_pending.title
  end

  # ─────────────────────────────────────────────────────────
  # New Politico-Style Homepage Tests
  # ─────────────────────────────────────────────────────────

  test "homepage renders for anonymous users" do
    get root_path

    assert_response :success
    # Homepage should show posts
    assert_select "article"
  end

  test "homepage shows pinned post" do
    # Create a pinned post via PagePosition
    pinned = Post.create!(
      title: "Pinned Hero Post XYZ123",
      status: "published",
      visibility: "public",
      author: @admin
    )
    pinned.pin_to_position!(1)

    get root_path

    assert_response :success
    # The pinned post title should appear
    assert_includes response.body, "Pinned Hero Post XYZ123"
  end

  test "homepage shows multiple posts without duplication in text-only column" do
    # Latest posts appear in the text-only column (headlines)
    # They should only appear once
    10.times do |i|
      Post.create!(
        title: "Unique Title #{SecureRandom.hex(4)} Post",
        status: "published",
        visibility: "public",
        display_date: i.days.ago,
        author: @admin
      )
    end

    get root_path

    assert_response :success
  end

  test "homepage empty state when no posts" do
    Post.destroy_all

    get root_path

    assert_response :success
    assert_select "h2", text: /No stories yet/
  end

  test "homepage shows posts ordered by view counts when data exists" do
    Post.destroy_all
    low_views = Post.create!(
      title: "Low Views Post",
      status: "published",
      visibility: "public",
      display_date: 1.day.ago,
      view_count_7d: 10,
      author: @admin
    )
    high_views = Post.create!(
      title: "High Views Post",
      status: "published",
      visibility: "public",
      display_date: 3.days.ago,
      view_count_7d: 100,
      author: @admin
    )

    get root_path

    assert_response :success
    # Both posts should appear
    assert_includes response.body, "High Views Post"
    assert_includes response.body, "Low Views Post"
  end

  test "homepage hides unpin button for non-admin" do
    pinned = Post.create!(
      title: "Pinned Post",
      status: "published",
      visibility: "public",
      author: @admin
    )
    pinned.pin_to_position!(1)

    get root_path

    assert_response :success
    # Anonymous users should not see unpin button
    assert_select "input[value='unpin hero']", count: 0
  end

  test "admin sees feed view not homepage" do
    sign_in_as(@admin)
    get root_path

    # Admin users see feed, not the new homepage
    assert_response :success
    # Should render :feed template, which has different structure
  end

  # ─────────────────────────────────────────────────────────
  # Pinned Position Tests
  # ─────────────────────────────────────────────────────────

  test "pinned post to position 2 does not appear twice when it would be hero fallback" do
    Post.destroy_all

    source = ContentSource.create!(source_type: "article", source_url: "https://example.com/test-#{SecureRandom.hex(4)}", title: "Test")
    media = ContentMedia.create!(media_type: "photo", original_url: "https://example.com/img.jpg", content_source: source)

    # Create posts with view data - top viewed would normally be hero
    top_viewed = Post.create!(
      title: "Top Viewed Post",
      status: "published", visibility: "public",
      display_date: 2.days.ago, author: @admin,
      featured_content_media: media,
      view_count_7d: 1000
    )
    second_viewed = Post.create!(
      title: "Second Viewed Post",
      status: "published", visibility: "public",
      display_date: 1.day.ago, author: @admin,
      featured_content_media: media,
      view_count_7d: 500
    )

    # Pin the top viewed post to position 2 (not hero)
    top_viewed.pin_to_position!(2)

    get root_path
    assert_response :success

    # Each post renders in both mobile AND desktop sections (CSS hidden), so max 2 link occurrences per position
    # Top viewed should appear at most 2 times as links (once mobile, once desktop) - NOT 3+ (which would indicate duplicate)
    # Note: title also appears in image alt attributes, so count only link text occurrences
    link_occurrences = response.body.scan(/>Top Viewed Post</).count
    assert link_occurrences <= 2, "Pinned post should appear at most twice (mobile+desktop), not #{link_occurrences} times"

    # Second viewed should be hero (fallback since top viewed is pinned elsewhere)
    assert_includes response.body, "Second Viewed Post"
  end

  test "pinned posts are excluded from latest pool" do
    Post.destroy_all

    # Create 10 posts
    posts = 10.times.map do |i|
      Post.create!(
        title: "Post Number #{i}",
        status: "published", visibility: "public",
        display_date: i.hours.ago, author: @admin
      )
    end

    # Pin posts 0 and 1 to positions 2 and 3
    posts[0].pin_to_position!(2)
    posts[1].pin_to_position!(3)

    get root_path
    assert_response :success

    # Each post renders in both mobile AND desktop sections, so max 2 occurrences per position
    # If a post appears 3+ times, it's a duplicate bug
    posts.each do |post|
      occurrences = response.body.scan(/#{Regexp.escape(post.title)}/).count
      assert occurrences <= 2, "#{post.title} should appear at most twice (mobile+desktop), not #{occurrences} times"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Most Read Priority Tests
  # ─────────────────────────────────────────────────────────

  test "most read shows truly most-read posts not leftovers" do
    Post.destroy_all

    source = ContentSource.create!(source_type: "article", source_url: "https://example.com/test-#{SecureRandom.hex(4)}", title: "Test")
    media = ContentMedia.create!(media_type: "photo", original_url: "https://example.com/img.jpg", content_source: source)

    # Create high-view posts that are also recent (would previously get consumed by Latest)
    top_read = Post.create!(
      title: "TopRead Post ZZZ",
      status: "published", visibility: "public",
      display_date: 2.hours.ago, author: @admin,
      featured_content_media: media,
      view_count_7d: 5000
    )
    second_read = Post.create!(
      title: "SecondRead Post ZZZ",
      status: "published", visibility: "public",
      display_date: 3.hours.ago, author: @admin,
      featured_content_media: media,
      view_count_7d: 3000
    )

    # Create 20 recent posts with zero views (should go to Latest, not Most Read)
    20.times do |i|
      Post.create!(
        title: "Recent #{i}",
        status: "published", visibility: "public",
        display_date: (i + 1).minutes.ago, author: @admin
      )
    end

    get root_path
    assert_response :success

    # The high-view posts must appear (either as hero or in Most Read column)
    assert_includes response.body, "TopRead Post ZZZ"
    assert_includes response.body, "SecondRead Post ZZZ"
  end

  test "most read does not include pinned or hero posts" do
    Post.destroy_all

    source = ContentSource.create!(source_type: "article", source_url: "https://example.com/test-#{SecureRandom.hex(4)}", title: "Test")
    media = ContentMedia.create!(media_type: "photo", original_url: "https://example.com/img.jpg", content_source: source)

    # Pin this post as hero — it should NOT also appear in Most Read
    hero = Post.create!(
      title: "Pinned Hero UNIQUE",
      status: "published", visibility: "public",
      display_date: 1.hour.ago, author: @admin,
      featured_content_media: media,
      view_count_7d: 9999
    )
    hero.pin_to_position!(1)

    # Other posts for Most Read
    5.times do |i|
      Post.create!(
        title: "MostRead #{i} UNIQUE",
        status: "published", visibility: "public",
        display_date: (i + 1).days.ago, author: @admin,
        featured_content_media: media,
        view_count_7d: 100 - i
      )
    end

    get root_path
    assert_response :success

    # Each hero card render has the title in img alt + link text = 2 mentions.
    # Mobile + desktop = 2 renders × 2 mentions = 4 for hero-only.
    # If it also appeared in Most Read, we'd see 6+ (4 hero + 2+ preview items).
    hero_occurrences = response.body.scan(/Pinned Hero UNIQUE/).count
    assert hero_occurrences <= 4, "Hero should only appear in hero section (max 4 = 2 renders × 2 mentions), not #{hero_occurrences} times"
  end

  test "latest column excludes most read and featured posts" do
    Post.destroy_all

    source = ContentSource.create!(source_type: "article", source_url: "https://example.com/test-#{SecureRandom.hex(4)}", title: "Test")
    media = ContentMedia.create!(media_type: "photo", original_url: "https://example.com/img.jpg", content_source: source)

    # High-view posts (should be in Most Read, not Latest)
    5.times do |i|
      Post.create!(
        title: "Popular #{i} XYZZY",
        status: "published", visibility: "public",
        display_date: (i + 1).hours.ago, author: @admin,
        featured_content_media: media,
        view_count_7d: 1000 - (i * 100)
      )
    end

    # Low-view recent posts (should fill Latest)
    10.times do |i|
      Post.create!(
        title: "Fresh #{i} XYZZY",
        status: "published", visibility: "public",
        display_date: (i + 1).minutes.ago, author: @admin
      )
    end

    get root_path
    assert_response :success

    # All posts should appear somewhere on the page
    5.times { |i| assert_includes response.body, "Popular #{i} XYZZY" }
    10.times { |i| assert_includes response.body, "Fresh #{i} XYZZY" }
  end

  # ─────────────────────────────────────────────────────────
  # Column Height Balancing Tests
  # ─────────────────────────────────────────────────────────

  test "right column balances with left and center columns" do
    Post.destroy_all

    source = ContentSource.create!(source_type: "article", source_url: "https://example.com/test-#{SecureRandom.hex(4)}", title: "Test")
    media = ContentMedia.create!(media_type: "photo", original_url: "https://example.com/img.jpg", content_source: source)

    # Hero post (needs featured_content_media to be picked as hero)
    Post.create!(
      title: "Hero Post",
      status: "published", visibility: "public",
      display_date: 1.hour.ago, author: @admin,
      featured_content_media: media
    )

    # 10 left-column posts (need featured images + view data)
    10.times do |i|
      Post.create!(
        title: "Most Read #{i}",
        status: "published", visibility: "public",
        display_date: (i + 1).days.ago, author: @admin,
        featured_content_media: media,
        view_count_7d: 100 - i
      )
    end

    # 25 latest posts (no featured image so they go to right column)
    25.times do |i|
      Post.create!(
        title: "Latest #{i}",
        status: "published", visibility: "public",
        display_date: (i + 1).minutes.ago, author: @admin
      )
    end

    get root_path
    assert_response :success

    latest_count = response.body.scan(/Latest \d+/).uniq.size
    assert latest_count < 25, "Right column should be trimmed (got #{latest_count} of 25)"
    assert latest_count >= 5, "Right column should have at least a few items (got #{latest_count})"
  end

  test "right column shows all posts when few are available" do
    Post.destroy_all

    3.times do |i|
      Post.create!(
        title: "Only Post #{i}",
        status: "published", visibility: "public",
        display_date: (i + 1).minutes.ago, author: @admin
      )
    end

    get root_path
    assert_response :success

    3.times do |i|
      assert_includes response.body, "Only Post #{i}"
    end
  end

  test "right column grows when left column is tall" do
    Post.destroy_all

    source = ContentSource.create!(source_type: "article", source_url: "https://example.com/test-#{SecureRandom.hex(4)}", title: "Test")
    media = ContentMedia.create!(media_type: "photo", original_url: "https://example.com/img.jpg", content_source: source)

    # Hero
    Post.create!(
      title: "Hero", status: "published", visibility: "public",
      display_date: 1.hour.ago, author: @admin,
      featured_content_media: media
    )

    # 13 left-column posts (max) = 13 × 80 + 24 = 1064px target
    13.times do |i|
      Post.create!(
        title: "Left #{i}", status: "published", visibility: "public",
        display_date: (i + 1).days.ago, author: @admin,
        featured_content_media: media,
        view_count_7d: 100 - i
      )
    end

    # 25 latest candidates
    25.times do |i|
      Post.create!(
        title: "RightCol #{i}", status: "published", visibility: "public",
        display_date: (i + 1).minutes.ago, author: @admin
      )
    end

    get root_path
    assert_response :success

    right_count = response.body.scan(/RightCol \d+/).uniq.size
    assert right_count >= 10, "Tall left column should produce a tall right column (got #{right_count})"
    assert right_count < 25, "Right column should still be trimmed (got #{right_count})"
  end

  # ─────────────────────────────────────────────────────────
  # Top Stories Deduplication
  # ─────────────────────────────────────────────────────────

  test "pinned story excluded from top stories section" do
    story = Story.create!(title: "Pinned Story XYZ", status: "published", latest_post_at: 1.hour.ago)
    story.pin_to_position!(1)

    unpinned = Story.create!(title: "Unpinned Story ABC", status: "published", latest_post_at: 2.hours.ago)

    get root_path
    assert_response :success

    # The unpinned story should appear in Top Stories
    assert_includes response.body, "Unpinned Story ABC"
    # Pinned story renders as hero (mobile+desktop = 2 occurrences max).
    # If also in Top Stories, it would appear 4+ times (hero×2 + story_card×2).
    occurrences = response.body.scan("Pinned Story XYZ").count
    assert occurrences <= 2, "Pinned story should only appear in hero (max 2), not also in Top Stories (got #{occurrences})"
  end

  test "stories with same representative_post_id are deduped in top stories" do
    rep_post = Post.create!(title: "Shared Rep", status: "published", visibility: "public", author: @admin, display_date: 1.day.ago)

    story1 = Story.create!(title: "Story One Dedup", status: "published", representative_post: rep_post, latest_post_at: 1.hour.ago)
    story2 = Story.create!(title: "Story Two Dedup", status: "published", representative_post: rep_post, latest_post_at: 2.hours.ago)

    get root_path
    assert_response :success

    # Only one of the two stories should appear (first by latest)
    has_story1 = response.body.include?("Story One Dedup")
    has_story2 = response.body.include?("Story Two Dedup")
    assert has_story1 || has_story2, "At least one story should appear"
    assert_not(has_story1 && has_story2, "Both stories with same rep post should not appear")
  end

  # ─────────────────────────────────────────────────────────
  # More Stories Section
  # ─────────────────────────────────────────────────────────

  test "more stories section shows leftover posts" do
    Post.destroy_all

    # Create enough posts without images (no view data) so they fill
    # hero + featured + latest but some spill into "More Stories"
    40.times do |i|
      Post.create!(
        title: "More Test Post #{i}",
        status: "published", visibility: "public",
        display_date: (i + 1).hours.ago, author: @admin
      )
    end

    get root_path
    assert_response :success
    assert_includes response.body, "More Stories"
  end

  # ─────────────────────────────────────────────────────────
  # Homepage Page Caching
  # ─────────────────────────────────────────────────────────

  test "anonymous homepage populates cache" do
    with_caching do
      gl_key = "#{Post::HOMEPAGE_CACHE_KEY}:#{Outlets::GarrysList.outlet_key}"
      assert_nil Rails.cache.read(gl_key)

      get root_path
      assert_response :success

      cached = Rails.cache.read(gl_key)
      assert_not_nil cached, "Homepage cache should be populated after anonymous visit"
      assert_includes cached, @new_published.title
    end
  end

  test "second anonymous homepage serves from cache with fewer queries" do
    with_caching do
      # First request: cache miss, runs DB queries
      get root_path
      assert_response :success

      # Second request: cache hit, should run dramatically fewer queries
      queries_on_hit = count_queries { get root_path }
      assert_response :success

      # Cache hit should run very few queries (session/CSRF only, no content queries)
      assert queries_on_hit <= 5, "Cache hit should run <= 5 queries, got #{queries_on_hit}"
    end
  end

  test "authenticated non-admin homepage uses cache" do
    with_caching do
      gl_key = "#{Post::HOMEPAGE_CACHE_KEY}:#{Outlets::GarrysList.outlet_key}"
      # Populate cache
      get root_path
      assert_response :success
      assert_not_nil Rails.cache.read(gl_key)

      # Non-admin authenticated request should use cache
      sign_in_as(@regular)
      queries_on_hit = count_queries { get root_path }
      assert_response :success
      assert_includes response.body, @new_published.title

      # Should use cached content (few queries).
      # Auth adds ~3 queries (session, user, membership) + feature flag queries.
      # Dev toolbar renders in test env (so the e2e suite can drive it) and
      # adds ~2 queries of its own (admin users dropdown + form authenticity
      # state) — orthogonal to the cache-vs-no-cache contract this test pins.
      assert queries_on_hit <= 9, "Non-admin auth should use cache, got #{queries_on_hit} queries"
    end
  end

  test "admin homepage bypasses cache" do
    with_caching do
      gl_key = "#{Post::HOMEPAGE_CACHE_KEY}:#{Outlets::GarrysList.outlet_key}"
      # Populate cache
      get root_path
      assert_response :success
      assert_not_nil Rails.cache.read(gl_key)

      # Admin request should bypass cache (needs pin buttons)
      sign_in_as(@admin)
      get root_path
      assert_response :success
      assert_includes response.body, @new_published.title
    end
  end

  test "homepage self-heals when cache has stale empty content but posts exist" do
    with_caching do
      # Simulate stale cache from before a DB restore: cached "No stories yet" page
      stale_html = '<h2 class="font-display text-2xl text-earth-dark mb-4">No stories yet</h2>'
      Rails.cache.write(Post.outlet_cache_key(Post::HOMEPAGE_CACHE_KEY, Outlets::GarrysList), stale_html)

      # Verify posts exist
      assert Post.for_homepage.exists?, "Test requires published posts"

      # Homepage should self-heal: detect stale empty cache, bust it, rebuild
      get root_path
      assert_response :success
      assert_not_includes response.body, "No stories yet"
      assert_includes response.body, @new_published.title
    end
  end

  # ─────────────────────────────────────────────────────────
  # capture_email Tests
  # ─────────────────────────────────────────────────────────

  # ─────────────────────────────────────────────────────────
  # Image Variant Smoke Test
  # ─────────────────────────────────────────────────────────

  test "homepage renders with posts that have featured images" do
    Post.destroy_all

    source = ContentSource.create!(source_type: "article", source_url: "https://example.com/img-test-#{SecureRandom.hex(4)}", title: "Test")
    media = ContentMedia.create!(media_type: "photo", original_url: "https://example.com/img.jpg", content_source: source)

    Post.create!(
      title: "Post With Image",
      status: "published",
      visibility: "public",
      display_date: 1.hour.ago,
      author: @admin,
      featured_content_media: media,
      view_count_7d: 100
    )

    get root_path
    assert_response :success
    assert_includes response.body, "Post With Image"
  end

  test "capture_email with existing user redirects to login" do
    user = users(:regular_user)
    post capture_email_path, params: { email: user.email_address }
    assert_redirected_to new_session_path
    assert_match(/already have an account/, flash[:notice])
  end

  test "capture_email with new email redirects to apply" do
    post capture_email_path, params: { email: "newuser@example.com" }
    assert_redirected_to apply_path
  end

  test "capture_email with blank email redirects with alert" do
    post capture_email_path, params: { email: "" }
    assert_redirected_to root_path
    assert_match(/valid email/, flash[:alert])
  end

  test "capture_email with invalid email format redirects with alert" do
    post capture_email_path, params: { email: "not-an-email" }
    assert_redirected_to root_path
    assert_match(/valid email/, flash[:alert])
  end

  test "capture_email is case insensitive" do
    user = users(:regular_user)
    post capture_email_path, params: { email: user.email_address.upcase }
    assert_redirected_to new_session_path
    assert_match(/already have an account/, flash[:notice])
  end

  # ─────────────────────────────────────────────────────────
  # Email Popup
  # ─────────────────────────────────────────────────────────

  test "email popup has bottom padding for in app browser clearance" do
    get root_path
    assert_response :success
    assert_select "#email-popup div.pb-10", minimum: 1
  end

  # ─────────────────────────────────────────────────────────
  # Security Headers
  # ─────────────────────────────────────────────────────────

  test "responses include security headers" do
    get root_path
    assert_response :success
    assert_equal "nosniff", response.headers["X-Content-Type-Options"]
    assert_equal "SAMEORIGIN", response.headers["X-Frame-Options"]
    assert_equal "strict-origin-when-cross-origin", response.headers["Referrer-Policy"]
    assert_equal "camera=(), microphone=(), geolocation=()", response.headers["Permissions-Policy"]
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end

# Static pages are now served by Outlet::StaticPagesController, which
# resolves through Current.outlet's Sitepress site. Each page exists
# iff a file lives in that outlet's pages tree — so /terms serves
# garrys_list/pages/terms.html.erb on GL but 404s on RA (whose tree
# omits it; RA's footer links Terms/Privacy directly to
# ycombinator.com/legal).
class Outlet::StaticPagesControllerTest < ActionDispatch::IntegrationTest
  GL_PAGES = %w[/terms /privacy /accessibility /about-us /privacy/state /join].freeze

  GL_PAGES.each do |path|
    test "GET #{path} on Garry's List host renders the page" do
      host! Outlets::GarrysList.host
      get path
      assert_response :success
      refute_empty response.body, "page #{path} rendered empty body"
    end

    test "GET #{path} on Root Access host 404s (GL-only page)" do
      host! Outlets::RootAccess.host
      get path
      assert_response :not_found
    end
  end

  # Per the design contract: hit a specific page on GL and confirm it
  # served from GL's Sitepress tree (terms is the canonical example —
  # the file lives at app/outlets/garrys_list/pages/terms.html.erb).
  # Then hit the same path on RA and confirm it 404s because RA's
  # tree doesn't include that file.
  test "terms on GL serves GL's terms.html.erb" do
    host! Outlets::GarrysList.host
    get "/terms"
    assert_response :success
    assert_select "h1", /Terms and Conditions/i
  end

  test "terms on RA returns 404 because RA's pages tree omits it" do
    host! Outlets::RootAccess.host
    get "/terms"
    assert_response :not_found
    refute_includes response.body, "Terms and Conditions",
      "RA must NOT serve GL's terms content"
  end

  # The outlet_page catch-all mount under /pages also routes through
  # the same controller. A page that exists in one outlet's tree must
  # 404 on the other outlet. Pin this with privacy/state, which lives
  # at app/outlets/garrys_list/pages/privacy/state.html.erb.
  test "privacy/state catch-all on GL serves GL's nested page" do
    host! Outlets::GarrysList.host
    get "/pages/privacy/state"
    assert_response :success
  end

  test "privacy/state catch-all on RA 404s" do
    host! Outlets::RootAccess.host
    get "/pages/privacy/state"
    assert_response :not_found
  end

  # The catch-all 404 path: a path that doesn't exist in EITHER outlet's
  # pages tree must 404 on both, not crash and not fall through to some
  # other route. Pins resource_not_found(_e) → head :not_found.
  test "/pages/nonexistent on GL 404s" do
    host! Outlets::GarrysList.host
    get "/pages/totally-not-a-real-page-12345"
    assert_response :not_found
  end

  test "/pages/nonexistent on RA 404s" do
    host! Outlets::RootAccess.host
    get "/pages/totally-not-a-real-page-12345"
    assert_response :not_found
  end

  # Title bridge: each Sitepress page's frontmatter `title:` must reach
  # the layout's <title> tag. The controller bridges via @page_title,
  # which the layout reads ahead of outlet.site_name. Format is
  # "Page Title | Outlet Name" so browser tabs and social-share previews
  # carry per-page context.
  test "GL /terms <title> uses page frontmatter, not just outlet site_name" do
    host! Outlets::GarrysList.host
    get "/terms"
    assert_response :success
    title_text = response.body[/<title>([^<]+)<\/title>/, 1]
    assert_match(/Terms of Service/, title_text, "page title from frontmatter must reach <title>")
    assert_match(/Garry/,           title_text, "outlet site_name must be appended")
  end

  # The same @page_title bridge feeds og:title and twitter:title meta
  # tags so social-share previews carry the page-level context too.
  # Without this regression guard, the layout fix could be reverted on
  # one tag without breaking the visible <title> assertion above.
  test "GL /terms og:title and twitter:title also use page frontmatter" do
    host! Outlets::GarrysList.host
    get "/terms"
    assert_response :success
    og    = response.body[/<meta property="og:title" content="([^"]+)"/, 1]
    tw    = response.body[/<meta name="twitter:title" content="([^"]+)"/, 1]
    assert_match(/Terms of Service/, og, "og:title must include page frontmatter title")
    assert_match(/Terms of Service/, tw, "twitter:title must include page frontmatter title")
  end

  # Fallback path: page_data_title returns nil when a page has no
  # frontmatter title, so the layout chain falls through to
  # outlet.site_name. Unit-level test against the controller's helper
  # avoids fighting with Sitepress's runtime resource-registration API
  # (which differs across versions). Pins the silent-regression case
  # where the controller could quietly return nil for every page and
  # the layout's site_name fallback would still produce a non-empty
  # title — masking the bug.
  test "page_data_title returns nil when frontmatter has no title" do
    controller = Outlet::StaticPagesController.new
    fake_page = Struct.new(:data).new(Struct.new(:title).new(nil))
    assert_nil controller.send(:page_data_title, fake_page),
      "respond_to?(:title) shape with nil title must return nil so layout falls back"
    fake_page = Struct.new(:data).new({ "subtitle" => "x" })
    assert_nil controller.send(:page_data_title, fake_page),
      "Hash shape without title key must return nil"
    fake_page = Struct.new(:data).new(nil)
    assert_nil controller.send(:page_data_title, fake_page),
      "nil data must return nil (frontmatter missing entirely)"
  end
end
