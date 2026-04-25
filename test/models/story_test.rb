require "test_helper"

class StoryTest < ActiveSupport::TestCase
  setup do
    @author = users(:admin_user)
  end

  # ─────────────────────────────────────────────────────────
  # Validations & Basics
  # ─────────────────────────────────────────────────────────

  test "requires title" do
    story = Story.new(status: "draft")
    assert_not story.valid?
    assert_includes story.errors[:title], "can't be blank"
  end

  test "requires valid status" do
    story = Story.new(title: "T", status: "invalid")
    assert_not story.valid?
  end

  test "creates with valid attributes" do
    story = Story.create!(title: "Test Story", status: "draft")
    assert story.persisted?
  end

  # ─────────────────────────────────────────────────────────
  # Admin Edit Tracking
  # ─────────────────────────────────────────────────────────

  test "admin_edited_at? returns true when within 14 days" do
    story = Story.create!(title: "T", status: "draft", admin_edited_at: 1.day.ago)
    assert story.admin_edited_at?
  end

  test "admin_edited_at? returns false when older than 14 days" do
    story = Story.create!(title: "T", status: "draft", admin_edited_at: 15.days.ago)
    assert_not story.admin_edited_at?
  end

  test "admin_edited_at? returns false when nil" do
    story = Story.create!(title: "T", status: "draft")
    assert_not story.admin_edited_at?
  end

  test "excluded_post_ids defaults to empty array" do
    story = Story.create!(title: "T", status: "draft")
    assert_equal [], story.excluded_post_ids
  end

  # ─────────────────────────────────────────────────────────
  # State Machine
  # ─────────────────────────────────────────────────────────

  test "publish! changes status to published" do
    story = Story.create!(title: "T", status: "draft")
    story.publish!
    assert story.published?
  end

  test "archive! changes status to archived" do
    story = Story.create!(title: "T", status: "published")
    story.archive!
    assert story.archived?
  end

  test "archive! auto-unpins from homepage" do
    story = Story.create!(title: "T", status: "published")
    story.pin_to_position!(1)
    assert story.pinned?

    story.archive!
    assert_not story.pinned?
    assert story.archived?
  end

  test "unarchive! changes status to draft" do
    story = Story.create!(title: "T", status: "archived")
    story.unarchive!
    assert story.draft?
  end

  # ─────────────────────────────────────────────────────────
  # Representative Post
  # ─────────────────────────────────────────────────────────

  test "representative_post association" do
    post = Post.create!(title: "P", author: @author, status: "published", visibility: "public")
    story = Story.create!(title: "T", status: "draft", representative_post: post)

    assert_equal post, story.representative_post
  end

  test "representative_post is optional" do
    story = Story.create!(title: "T", status: "draft")
    assert_nil story.representative_post
  end

  # ─────────────────────────────────────────────────────────
  # Featurable
  # ─────────────────────────────────────────────────────────

  test "featured_title returns title" do
    story = Story.create!(title: "Big Story", status: "draft")
    assert_equal "Big Story", story.featured_title
  end

  test "featured_tldr returns tldr" do
    story = Story.create!(title: "T", status: "draft", tldr: "Short summary")
    assert_equal "Short summary", story.featured_tldr
  end

  test "featured_type returns :story" do
    story = Story.new(title: "T", status: "draft")
    assert_equal :story, story.featured_type
  end

  test "featured_path returns story path" do
    story = Story.create!(title: "T", status: "draft")
    assert_equal "/stories/#{story.id}", story.featured_path
  end

  test "featured_image_url returns representative post image" do
    source = ContentSource.create!(source_type: "article", source_url: "https://example.com/s-#{SecureRandom.hex(4)}", title: "T")
    media = ContentMedia.create!(media_type: "photo", original_url: "https://example.com/img.jpg", content_source: source)
    post = Post.create!(title: "P", author: @author, status: "published", visibility: "public", featured_content_media: media)
    story = Story.create!(title: "T", status: "draft", representative_post: post)

    assert_not_nil story.featured_image_url
  end

  test "featured_image_url returns nil without representative post" do
    story = Story.create!(title: "T", status: "draft")
    assert_nil story.featured_image_url
  end

  # ─────────────────────────────────────────────────────────
  # Post Management
  # ─────────────────────────────────────────────────────────

  test "add_post! creates story_post and recomputes stats" do
    story = Story.create!(title: "T", status: "draft", post_count: 0)
    post = Post.create!(title: "P", author: @author, status: "published", visibility: "public", display_date: 1.day.ago)

    story.add_post!(post)
    story.reload

    assert_equal 1, story.post_count
    assert_includes story.posts, post
  end

  test "add_post! is idempotent" do
    story = Story.create!(title: "T", status: "draft", post_count: 0)
    post = Post.create!(title: "P", author: @author, status: "published", visibility: "public")

    story.add_post!(post)
    story.add_post!(post)
    story.reload

    assert_equal 1, story.post_count
  end

  test "remove_post! destroys story_post and recomputes stats" do
    story = Story.create!(title: "T", status: "draft", post_count: 0)
    post = Post.create!(title: "P", author: @author, status: "published", visibility: "public")
    story.add_post!(post)

    story.remove_post!(post)
    story.reload

    assert_equal 0, story.post_count
    assert_not_includes story.posts, post
  end

  # ─────────────────────────────────────────────────────────
  # merge_from!
  # ─────────────────────────────────────────────────────────

  test "merge_from! moves posts and archives source" do
    target = Story.create!(title: "Target", status: "published", post_count: 0)
    source = Story.create!(title: "Source", status: "published", post_count: 0)

    post1 = Post.create!(title: "P1", author: @author, status: "published", visibility: "public", display_date: 1.day.ago)
    post2 = Post.create!(title: "P2", author: @author, status: "published", visibility: "public", display_date: 2.days.ago)
    post3 = Post.create!(title: "P3", author: @author, status: "published", visibility: "public", display_date: 3.days.ago)

    target.add_post!(post1)
    source.add_post!(post2)
    source.add_post!(post3)

    target.merge_from!(source)
    target.reload
    source.reload

    assert_includes target.post_ids, post1.id
    assert_includes target.post_ids, post2.id
    assert_includes target.post_ids, post3.id
    assert_equal 3, target.post_count
    assert source.archived?
  end

  test "merge_from! does not duplicate shared posts" do
    target = Story.create!(title: "Target", status: "published", post_count: 0)
    source = Story.create!(title: "Source", status: "published", post_count: 0)

    shared_post = Post.create!(title: "Shared", author: @author, status: "published", visibility: "public", display_date: 1.day.ago)
    target.add_post!(shared_post)
    source.add_post!(shared_post)

    target.merge_from!(source)
    target.reload

    assert_equal 1, target.story_posts.where(post: shared_post).count
    assert_equal 1, target.post_count
  end

  test "merge_from! copies commentary from source for new posts only" do
    target = Story.create!(title: "Target", status: "published", post_count: 0)
    source = Story.create!(title: "Source", status: "published", post_count: 0)

    shared = Post.create!(title: "Shared", author: @author, status: "published", visibility: "public", display_date: 1.day.ago)
    new_post = Post.create!(title: "New", author: @author, status: "published", visibility: "public", display_date: 2.days.ago)

    target.add_post!(shared)
    target.story_posts.find_by(post: shared).update!(commentary: "Target commentary")

    source.add_post!(shared)
    source.story_posts.find_by(post: shared).update!(commentary: "Source commentary")
    source.add_post!(new_post)
    source.story_posts.find_by(post: new_post).update!(commentary: "New post commentary")

    target.merge_from!(source)
    target.reload

    # Shared post keeps target's commentary (not overwritten)
    assert_equal "Target commentary", target.story_posts.find_by(post: shared).commentary
    # New post gets source's commentary
    assert_equal "New post commentary", target.story_posts.find_by(post: new_post).commentary
  end

  test "merge_from! unpins source story" do
    target = Story.create!(title: "Target", status: "published", post_count: 0)
    source = Story.create!(title: "Source", status: "published", post_count: 0)
    source.pin_to_position!(1)

    post1 = Post.create!(title: "P1", author: @author, status: "published", visibility: "public", display_date: 1.day.ago)
    post2 = Post.create!(title: "P2", author: @author, status: "published", visibility: "public", display_date: 2.days.ago)
    source.add_post!(post1)
    source.add_post!(post2)

    target.merge_from!(source)
    source.reload

    assert_not source.pinned?
    assert source.archived?
  end

  # ─────────────────────────────────────────────────────────
  # Homepage Cache Invalidation
  # ─────────────────────────────────────────────────────────

  test "invalidates homepage cache on publish" do
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new

    story = Story.create!(title: "T", status: "draft")
    homepage_keys = Post.outlet_cache_keys(Post::HOMEPAGE_CACHE_KEY)
    homepage_keys.each { |k| Rails.cache.write(k, "cached") }

    story.publish!

    homepage_keys.each { |k| assert_nil Rails.cache.read(k) }
  ensure
    Rails.cache = original_cache
  end

  test "invalidates homepage cache on archive" do
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new

    story = Story.create!(title: "T", status: "published")
    homepage_keys = Post.outlet_cache_keys(Post::HOMEPAGE_CACHE_KEY)
    homepage_keys.each { |k| Rails.cache.write(k, "cached") }

    story.archive!

    homepage_keys.each { |k| assert_nil Rails.cache.read(k) }
  ensure
    Rails.cache = original_cache
  end

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  test "published scope" do
    pub = Story.create!(title: "Pub", status: "published")
    draft = Story.create!(title: "Draft", status: "draft")

    assert_includes Story.published, pub
    assert_not_includes Story.published, draft
  end

  test "active scope includes draft and published" do
    pub = Story.create!(title: "Pub", status: "published")
    draft = Story.create!(title: "Draft", status: "draft")
    archived = Story.create!(title: "Arc", status: "archived")

    active = Story.active
    assert_includes active, pub
    assert_includes active, draft
    assert_not_includes active, archived
  end

  # ─────────────────────────────────────────────────────────
  # On Deck Status
  # ─────────────────────────────────────────────────────────

  test "on_deck? returns true for on_deck status" do
    story = Story.create!(title: "T", status: "on_deck")
    assert story.on_deck?
  end

  test "on_deck? returns false for other statuses" do
    story = Story.create!(title: "T", status: "draft")
    assert_not story.on_deck?
  end

  test "on_deck stories excluded from published scope" do
    on_deck = Story.create!(title: "OD", status: "on_deck")
    assert_not_includes Story.published, on_deck
  end

  test "on_deck stories included in active scope" do
    on_deck = Story.create!(title: "OD", status: "on_deck")
    assert_includes Story.active, on_deck
  end

  test "on_deck scope returns only on_deck stories" do
    on_deck = Story.create!(title: "OD", status: "on_deck")
    pub = Story.create!(title: "Pub", status: "published")

    assert_includes Story.on_deck, on_deck
    assert_not_includes Story.on_deck, pub
  end

  # ─────────────────────────────────────────────────────────
  # exa_search_query
  # ─────────────────────────────────────────────────────────

  test "exa_search_query returns title when no tldr" do
    story = Story.create!(title: "SF Mayor Race", status: "draft")
    assert_equal "SF Mayor Race", story.exa_search_query
  end

  test "exa_search_query includes truncated tldr" do
    story = Story.create!(title: "SF Mayor Race", tldr: "A" * 200, status: "draft")
    query = story.exa_search_query
    assert_includes query, "SF Mayor Race"
    assert query.length <= 115  # title + space + truncated tldr
  end

  test "exa_search_query squishes whitespace" do
    story = Story.create!(title: "  SF   Mayor  Race  ", status: "draft")
    assert_equal "SF Mayor Race", story.exa_search_query
  end
end
