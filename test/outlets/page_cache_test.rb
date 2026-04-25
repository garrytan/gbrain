# frozen_string_literal: true

require "test_helper"

# Outlets::PageCache is the only place the app builds + invalidates the
# per-outlet page cache keys. These tests pin down the contract: which
# keys get cleared by which method, and which DON'T (so we don't quietly
# regress to clearing more than we need or — worse — clearing too few).
class Outlets::PageCacheTest < ActiveSupport::TestCase
  setup do
    @original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    @gl = Outlets::GarrysList
    @ra = Outlets::RootAccess
  end

  teardown do
    Rails.cache = @original_cache
  end

  # ── read_key ────────────────────────────────────────────────

  test "read_key formats as <base>:<outlet_key>" do
    assert_equal "#{Post::HOMEPAGE_CACHE_KEY}:GarrysList", Outlets::PageCache.read_key(:homepage, @gl)
    assert_equal "#{Post::HOMEPAGE_CACHE_KEY}:RootAccess", Outlets::PageCache.read_key(:homepage, @ra)
  end

  test "read_key defaults to Current.outlet" do
    Current.outlet = @ra
    assert_equal "#{Post::FEED_CACHE_KEY}:RootAccess", Outlets::PageCache.read_key(:feed)
  ensure
    Current.outlet = @gl  # OutletTestHelper resets between tests, but be explicit
  end

  test "read_key raises KeyError for unknown page symbol" do
    assert_raises(KeyError) { Outlets::PageCache.read_key(:bogus) }
  end

  test "every PAGE has a read_key + invalidate_listings round-trip" do
    Outlets::PageCache::PAGES.each_key do |page|
      key = Outlets::PageCache.read_key(page, @gl)
      Rails.cache.write(key, "x")
      assert_equal "x", Rails.cache.read(key), "wrote #{page} → #{key}"
      Outlets::PageCache.invalidate_listings(page)
      assert_nil Rails.cache.read(key), "invalidate_listings(:#{page}) should clear it"
    end
  end

  # ── invalidate_listings ─────────────────────────────────────

  test "invalidate_listings (no args) clears every listing for every outlet" do
    Outlets::PageCache::PAGES.each_key do |page|
      Outlets::Hosted.all.each do |outlet|
        Rails.cache.write(Outlets::PageCache.read_key(page, outlet), "cached")
      end
    end

    Outlets::PageCache.invalidate_listings

    Outlets::PageCache::PAGES.each_key do |page|
      Outlets::Hosted.all.each do |outlet|
        assert_nil Rails.cache.read(Outlets::PageCache.read_key(page, outlet)),
          "expected listing :#{page} for #{outlet.outlet_key} to be cleared"
      end
    end
  end

  test "invalidate_listings(:homepage) does NOT clear other pages" do
    homepage_key = Outlets::PageCache.read_key(:homepage, @gl)
    feed_key = Outlets::PageCache.read_key(:feed, @gl)
    Rails.cache.write(homepage_key, "h")
    Rails.cache.write(feed_key, "f")

    Outlets::PageCache.invalidate_listings(:homepage)

    assert_nil Rails.cache.read(homepage_key)
    assert_equal "f", Rails.cache.read(feed_key), "feed cache must survive a homepage-only invalidation"
  end

  # ── invalidate_post_show — single outlet, not all ───────────

  test "invalidate_post_show clears ONLY the named outlet's key" do
    gl_key = Post.show_cache_key("hello", @gl.outlet_key)
    ra_key = Post.show_cache_key("hello", @ra.outlet_key)
    Rails.cache.write(gl_key, "gl-html")
    Rails.cache.write(ra_key, "ra-html")

    Outlets::PageCache.invalidate_post_show("hello", @gl.outlet_key)

    assert_nil Rails.cache.read(gl_key), "GL post-show cache should be cleared"
    assert_equal "ra-html", Rails.cache.read(ra_key), "RA post-show cache must NOT be touched"
  end

  test "invalidate_post_show is a no-op for blank slug" do
    gl_key = Post.show_cache_key("real", @gl.outlet_key)
    Rails.cache.write(gl_key, "x")
    assert_nothing_raised { Outlets::PageCache.invalidate_post_show(nil, @gl.outlet_key) }
    assert_nothing_raised { Outlets::PageCache.invalidate_post_show("", @gl.outlet_key) }
    assert_equal "x", Rails.cache.read(gl_key)
  end

  test "invalidate_post_show is a no-op for blank outlet_key" do
    # Caller passes nil when newsroom is gone (destroyed-with-newsroom).
    # We accept the orphaned cache rather than crashing the destroy path.
    assert_nothing_raised { Outlets::PageCache.invalidate_post_show("slug", nil) }
    assert_nothing_raised { Outlets::PageCache.invalidate_post_show("slug", "") }
  end

  # ── invalidate_story_show — single outlet, not all ──────────

  test "invalidate_story_show clears ONLY the named outlet's key" do
    gl_key = Story.show_cache_key(42, @gl.outlet_key)
    ra_key = Story.show_cache_key(42, @ra.outlet_key)
    Rails.cache.write(gl_key, "gl")
    Rails.cache.write(ra_key, "ra")

    Outlets::PageCache.invalidate_story_show(42, @ra.outlet_key)

    assert_equal "gl", Rails.cache.read(gl_key)
    assert_nil Rails.cache.read(ra_key)
  end

  test "invalidate_story_show no-ops on blank outlet_key" do
    assert_nothing_raised { Outlets::PageCache.invalidate_story_show(1, nil) }
  end

  # ── invalidate_all — the admin nuke ─────────────────────────

  test "invalidate_all clears listings + every published post + story show across all outlets" do
    author = users(:admin_user)
    post = Post.create!(title: "Nuke Me #{SecureRandom.hex(2)}", author: author, status: "published", visibility: "public", newsroom: newsrooms(:garrys_list))
    story = Story.create!(title: "Story #{SecureRandom.hex(2)}", status: "published", newsroom: newsrooms(:garrys_list))

    listing_keys = Outlets::PageCache::PAGES.keys.flat_map do |page|
      Outlets::Hosted.all.map { |o| Outlets::PageCache.read_key(page, o) }
    end
    show_keys = Outlets::Hosted.all.flat_map do |o|
      [Post.show_cache_key(post.slug, o.outlet_key), Story.show_cache_key(story.id, o.outlet_key)]
    end
    (listing_keys + show_keys).each { |k| Rails.cache.write(k, "cached") }

    Outlets::PageCache.invalidate_all

    (listing_keys + show_keys).each do |k|
      assert_nil Rails.cache.read(k), "expected #{k} to be cleared by invalidate_all"
    end
  end
end

# Post.show_cache_key is the format string PageCache reads/writes through.
# Both helpers must agree on the shape, and both must fail loud rather than
# producing a "post_show:/<slug>" garbage key when no outlet is in scope.
class PostShowCacheKeyTest < ActiveSupport::TestCase
  test "format matches PageCache.read_key shape (base:outlet/slug)" do
    key = Post.show_cache_key("hello", "GarrysList")
    assert key.start_with?("#{Post::SHOW_CACHE_KEY_PREFIX}:GarrysList/"), "got: #{key}"
    assert_equal "#{Post::SHOW_CACHE_KEY_PREFIX}:GarrysList/hello", key
  end

  test "raises ArgumentError when outlet_key is nil and Current.outlet is nil" do
    Current.outlet = nil
    assert_raises(ArgumentError) { Post.show_cache_key("slug") }
  ensure
    Current.outlet = Outlets::GarrysList
  end

  test "raises ArgumentError when outlet_key is explicitly nil" do
    assert_raises(ArgumentError) { Post.show_cache_key("slug", nil) }
  end

  test "raises ArgumentError when outlet_key is blank string" do
    assert_raises(ArgumentError) { Post.show_cache_key("slug", "") }
  end

  test "uses Current.outlet by default" do
    Current.outlet = Outlets::RootAccess
    assert_equal "#{Post::SHOW_CACHE_KEY_PREFIX}:RootAccess/x", Post.show_cache_key("x")
  ensure
    Current.outlet = Outlets::GarrysList
  end
end

# Story.show_cache_key has the same shape contract.
class StoryShowCacheKeyTest < ActiveSupport::TestCase
  test "format matches PageCache.read_key shape (base:outlet/id)" do
    key = Story.show_cache_key(7, "GarrysList")
    assert_equal "#{Story::SHOW_CACHE_KEY_PREFIX}:GarrysList/7", key
  end
end
