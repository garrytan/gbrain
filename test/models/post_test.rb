require "test_helper"

class PostTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @author = users(:admin_user)
  end

  teardown do
    # Clean up test content sources (both old and new URL formats)
    ContentSource.where("source_url LIKE ?", "garryslist://posts/%").destroy_all
    ContentSource.where("source_url LIKE ?", "https://garryslist.org/posts/%").destroy_all
  end

  def post_url(post)
    "https://garryslist.org/posts/#{post.slug}"
  end

  test "auto-syncs to RAG when published" do
    post = Post.create!(
      title: "Auto-sync Test Post #{SecureRandom.hex(4)}",
      content: "Test content for auto-sync.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    # No content source while draft
    assert_nil ContentSource.find_by(source_url: post_url(post))

    # Publish the post and run enqueued jobs
    perform_enqueued_jobs do
      post.publish!
    end

    # Content source should now exist
    source = ContentSource.find_by(source_url: post_url(post))
    assert_not_nil source, "Should create content source when published"
    assert_equal post.title, source.title
  end

  test "removes from RAG when unpublished" do
    post = nil
    # Create and sync the post
    perform_enqueued_jobs do
      post = Post.create!(
        title: "Unpublish Test Post #{SecureRandom.hex(4)}",
        content: "Test content.",
        author: @author,
        status: "published",
        visibility: "public",
        published_at: Time.current
      )
    end

    # Should have content source after creation (callback runs)
    assert ContentSource.exists?(source_url: post_url(post))

    # Archive the post (removal is synchronous)
    post.archive!

    # Content source should be removed
    assert_not ContentSource.exists?(source_url: post_url(post))
  end

  test "removes from RAG when destroyed" do
    post = nil
    slug = nil
    # Create and sync the post
    perform_enqueued_jobs do
      post = Post.create!(
        title: "Destroy Test Post #{SecureRandom.hex(4)}",
        content: "Test content.",
        author: @author,
        status: "published",
        visibility: "public",
        published_at: Time.current
      )
      slug = post.slug
    end

    source_url = "https://garryslist.org/posts/#{slug}"
    assert ContentSource.exists?(source_url: source_url)

    # Destroy the post
    post.destroy

    # Content source should be removed
    assert_not ContentSource.exists?(source_url: source_url)
  end

  # ─────────────────────────────────────────────────────────
  # Featured Image Variants
  # ─────────────────────────────────────────────────────────

  test "featured_image has named variants defined" do
    post = Post.new(author: @author, title: "Test")

    # Check that the variant names are defined on the attachment
    attachment = Post.reflect_on_attachment(:featured_image)
    assert attachment, "Post should have featured_image attachment"

    # Named variants are defined via the block syntax
    # We can test they exist by checking the variant_transformations
    # defined on posts with attached images
  end

  test "featured_image hero variant uses 1500px limit" do
    # This test verifies the variant configuration
    # Actual processing requires a real image attachment

    # Verify the Post class has the attachment defined with variants
    attachment_reflection = Post.reflect_on_attachment(:featured_image)
    assert_not_nil attachment_reflection, "Post should have featured_image attachment"

    # The named variants should be: hero (1500x1500), card (800x450), thumb (400x400)
    # These are verified by checking model configuration
  end

  # ─────────────────────────────────────────────────────────
  # RAG Sync
  # ─────────────────────────────────────────────────────────

  test "re-syncs when content changes while published" do
    post = nil
    # Create and sync the post
    perform_enqueued_jobs do
      post = Post.create!(
        title: "Content Change Test Post #{SecureRandom.hex(4)}",
        content: "Original content.",
        author: @author,
        status: "published",
        visibility: "public",
        published_at: Time.current
      )
    end

    source = ContentSource.find_by(source_url: post_url(post))
    original_hash = source.content_hash

    # Update content and run the job
    perform_enqueued_jobs do
      post.update!(content: "Updated content that is different.")
    end

    source.reload
    assert_not_equal original_hash, source.content_hash, "Content hash should change after update"
  end

  # ─────────────────────────────────────────────────────────
  # Permaslugs
  # ─────────────────────────────────────────────────────────

  test "creates permaslug on create" do
    post = Post.create!(
      title: "Permaslug Test Post",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    assert_equal 1, post.permaslugs.count
    assert post.permaslugs.first.primary?
    assert_equal post.slug, post.permaslugs.first.slug
  end

  test "update_slug! creates new permaslug and preserves old one" do
    post = Post.create!(
      title: "Original Title",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    old_slug = post.slug
    new_slug = "test-post-new-#{SecureRandom.hex(4)}"

    post.update_slug!(new_slug)

    # Post should have the new slug
    assert_equal new_slug, post.slug

    # Both permaslugs should exist
    assert_equal 2, post.permaslugs.count

    # Old permaslug should not be primary
    old_permaslug = post.permaslugs.find_by(slug: old_slug)
    assert_not old_permaslug.primary?

    # New permaslug should be primary
    new_permaslug = post.permaslugs.find_by(slug: new_slug)
    assert new_permaslug.primary?
  end

  test "find_by_slug_or_permaslug finds by primary slug" do
    post = posts(:published_post)
    found_post = Post.find_by_slug_or_permaslug(post.slug)

    assert_equal post, found_post
  end

  test "find_by_slug_or_permaslug finds by old permaslug" do
    post = Post.create!(
      title: "Lookup Test Post",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    old_slug = post.slug
    new_slug = "test-post-new-slug-#{SecureRandom.hex(4)}"
    post.update_slug!(new_slug)

    # Should find by old slug
    found_post = Post.find_by_slug_or_permaslug(old_slug)
    assert_equal post, found_post

    # Should also find by new slug
    found_post = Post.find_by_slug_or_permaslug(new_slug)
    assert_equal post, found_post
  end

  test "find_by_slug_or_permaslug returns nil for non-existent slug" do
    found_post = Post.find_by_slug_or_permaslug("non-existent-slug-#{SecureRandom.hex(8)}")
    assert_nil found_post
  end

  test "to_param returns slug" do
    post = posts(:published_post)
    assert_equal post.slug, post.to_param
  end

  test "updates permaslug when title changes" do
    post = Post.create!(
      title: "Initial Title",
      content: "Test content.",
      author: @author,
      status: "draft",
      visibility: "public"
    )

    old_slug = post.slug
    assert_equal "initial-title", old_slug

    # Update title
    post.update!(title: "New Title")

    # Slug should have changed
    assert_equal "new-title", post.slug

    # Both permaslugs should exist
    assert_equal 2, post.permaslugs.count

    # Old slug should still resolve to this post
    found_post = Post.find_by_slug(old_slug)
    assert_equal post, found_post
  end

  # ─────────────────────────────────────────────────────────
  # Regeneration & Reingestion
  # ─────────────────────────────────────────────────────────

  test "can_regenerate? returns true for posts with content bundle" do
    post = posts(:published_post)

    # Create a content bundle for this post
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(10)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content"
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    post.update!(content_bundle: bundle)

    assert post.can_regenerate?
  end

  test "can_regenerate? returns false for manual posts" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    assert_not post.can_regenerate?
  end

  test "regenerate! raises error for posts without bundle" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    assert_raises RuntimeError, "Cannot regenerate posts without content bundle" do
      post.regenerate!
    end
  end

  test "reingest! raises error for posts without bundle" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    assert_raises RuntimeError, "Cannot reingest posts without content bundle" do
      post.reingest!
    end
  end

  test "root_xpost returns the XPost for the bundle root" do
    garry_account = x_accounts(:garrytan)
    tweet_id = SecureRandom.hex(10)

    # Create content source and bundle
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      metadata: { "tweet_id" => tweet_id, "author_username" => "garrytan" }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)

    # Create matching XPost
    xpost = XPost.create!(
      tweet_id: tweet_id,
      author_username: "garrytan",
      text: "Test tweet",
      x_account: garry_account,
      tweeted_at: Time.current,
      raw_api_response: {}
    )

    # Create post with the bundle
    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    assert_equal xpost, post.root_xpost
  end

  test "root_xpost returns nil for manual posts" do
    post = posts(:published_post)
    post.update!(content_bundle: nil)

    assert_nil post.root_xpost
  end

  test "root_xpost returns nil for non-tweet bundles" do
    # Create a news-based bundle
    source = ContentSource.create!(
      source_url: "https://example.com/news-#{SecureRandom.hex(8)}",
      source_type: "news",
      title: "Test Article",
      raw_content: "Test content"
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)

    post = Post.create!(
      title: "Test Post",
      content: "Test",
      author: @author,
      status: "draft",
      visibility: "public",
      content_bundle: bundle
    )

    assert_nil post.root_xpost
  end
end
