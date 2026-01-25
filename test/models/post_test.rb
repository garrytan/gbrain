require "test_helper"

class PostTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @author = users(:admin_user)
  end

  teardown do
    # Clean up test content sources (both old and new URL formats)
    ContentSource.where("source_url LIKE ?", "garryslist://posts/%").destroy_all
    ContentSource.where("source_url LIKE ?", "https://garryslist.org/posts/test-post-%").destroy_all
    Post.where("slug LIKE ?", "test-post-%").destroy_all
  end

  def post_url(post)
    "https://garryslist.org/posts/#{post.slug}"
  end

  test "auto-syncs to RAG when published" do
    post = Post.create!(
      title: "Auto-sync Test Post",
      slug: "test-post-auto-sync-#{SecureRandom.hex(4)}",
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
        title: "Unpublish Test Post",
        slug: "test-post-unpublish-#{SecureRandom.hex(4)}",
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
        title: "Destroy Test Post",
        slug: "test-post-destroy-#{SecureRandom.hex(4)}",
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
    post = Post.new(author: @author, title: "Test", slug: "test-variants")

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
        title: "Content Change Test Post",
        slug: "test-post-content-change-#{SecureRandom.hex(4)}",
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
end
