require "test_helper"

class PagePositionTest < ActiveSupport::TestCase
  setup do
    @author = users(:admin_user)
  end

  test "validates presence of page" do
    pp = PagePosition.new(position: 1, positionable: Post.create!(title: "T", author: @author, status: "draft", visibility: "public"))
    assert_not pp.valid?
    assert_includes pp.errors[:page], "can't be blank"
  end

  test "validates presence of position" do
    pp = PagePosition.new(page: "homepage", positionable: Post.create!(title: "T", author: @author, status: "draft", visibility: "public"))
    assert_not pp.valid?
    assert_includes pp.errors[:position], "can't be blank"
  end

  test "validates uniqueness of position scoped to page" do
    post1 = Post.create!(title: "P1", author: @author, status: "published", visibility: "public")
    post2 = Post.create!(title: "P2", author: @author, status: "published", visibility: "public")
    PagePosition.create!(page: "homepage", position: 1, positionable: post1)

    pp2 = PagePosition.new(page: "homepage", position: 1, positionable: post2)
    assert_not pp2.valid?
  end

  test "same position on different pages is allowed" do
    post1 = Post.create!(title: "P1", author: @author, status: "published", visibility: "public")
    post2 = Post.create!(title: "P2", author: @author, status: "published", visibility: "public")
    PagePosition.create!(page: "homepage", position: 1, positionable: post1)
    pp2 = PagePosition.new(page: "other_page", position: 1, positionable: post2)
    assert pp2.valid?
  end

  test "position_name returns correct name for homepage" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    pp = PagePosition.create!(page: "homepage", position: 1, positionable: post)
    assert_equal "Hero", pp.position_name

    pp.update!(position: 3)
    assert_equal "Headline 2", pp.position_name
  end

  test "position_name returns fallback for unknown position" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    pp = PagePosition.new(page: "unknown_page", position: 99, positionable: post)
    assert_equal "Position 99", pp.position_name
  end

  test "positions_for returns hash for known page" do
    positions = PagePosition.positions_for("homepage")
    assert_equal 5, positions.size
    assert_equal "Hero", positions[1]
    assert_equal "Card Right", positions[5]
  end

  test "positions_for returns empty hash for unknown page" do
    assert_equal({}, PagePosition.positions_for("nonexistent"))
  end

  test "at_position returns positionable or nil" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    PagePosition.create!(page: "homepage", position: 2, positionable: post)

    assert_equal post, PagePosition.at_position(2, page: "homepage")
    assert_nil PagePosition.at_position(3, page: "homepage")
  end

  test "occupied_positions returns hash of position to positionable" do
    post1 = Post.create!(title: "P1", author: @author, status: "published", visibility: "public")
    post2 = Post.create!(title: "P2", author: @author, status: "published", visibility: "public")
    PagePosition.create!(page: "homepage", position: 1, positionable: post1)
    PagePosition.create!(page: "homepage", position: 3, positionable: post2)

    occupied = PagePosition.occupied_positions(page: "homepage")
    assert_equal post1, occupied[1]
    assert_nil occupied[2]
    assert_equal post2, occupied[3]
  end

  test "invalidates homepage cache on create" do
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new

    story = Story.create!(title: "S", status: "draft")
    homepage_keys = Post.outlet_cache_keys(Post::HOMEPAGE_CACHE_KEY)
    feed_keys = Post.outlet_cache_keys(Post::FEED_CACHE_KEY)
    homepage_keys.each { |k| Rails.cache.write(k, "cached") }
    feed_keys.each { |k| Rails.cache.write(k, "cached_feed") }

    PagePosition.create!(page: "homepage", position: 1, positionable: story)

    homepage_keys.each { |k| assert_nil Rails.cache.read(k) }
    feed_keys.each { |k| assert_nil Rails.cache.read(k) }
  ensure
    Rails.cache = original_cache
  end

  test "invalidates homepage cache on destroy" do
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new

    story = Story.create!(title: "S", status: "draft")
    pp = PagePosition.create!(page: "homepage", position: 1, positionable: story)

    homepage_keys = Post.outlet_cache_keys(Post::HOMEPAGE_CACHE_KEY)
    homepage_keys.each { |k| Rails.cache.write(k, "cached") }
    pp.destroy!

    homepage_keys.each { |k| assert_nil Rails.cache.read(k) }
  ensure
    Rails.cache = original_cache
  end

  test "does not invalidate homepage cache for non-homepage pages" do
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new

    story = Story.create!(title: "S", status: "draft")
    homepage_keys = Post.outlet_cache_keys(Post::HOMEPAGE_CACHE_KEY)
    homepage_keys.each { |k| Rails.cache.write(k, "cached") }

    PagePosition.create!(page: "other_page", position: 1, positionable: story)

    homepage_keys.each { |k| assert_equal "cached", Rails.cache.read(k) }
  ensure
    Rails.cache = original_cache
  end

  test "supports polymorphic with Story" do
    story = Story.create!(title: "Test Story", status: "published")
    pp = PagePosition.create!(page: "homepage", position: 4, positionable: story)

    assert_equal story, pp.positionable
    assert_equal "Story", pp.positionable_type
    assert_equal story, PagePosition.at_position(4, page: "homepage")
  end
end
