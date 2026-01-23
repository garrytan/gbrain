require "test_helper"

class PostTest < ActiveSupport::TestCase
  setup do
    @author = users(:admin_user)
  end

  teardown do
    ContentSource.where("source_url LIKE ?", "garryslist://posts/%").destroy_all
    Post.where("slug LIKE ?", "test-post-%").destroy_all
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
    assert_nil ContentSource.find_by(source_url: "garryslist://posts/#{post.id}")

    # Publish the post
    post.publish!

    # Content source should now exist
    source = ContentSource.find_by(source_url: "garryslist://posts/#{post.id}")
    assert_not_nil source, "Should create content source when published"
    assert_equal post.title, source.title
  end

  test "removes from RAG when unpublished" do
    post = Post.create!(
      title: "Unpublish Test Post",
      slug: "test-post-unpublish-#{SecureRandom.hex(4)}",
      content: "Test content.",
      author: @author,
      status: "published",
      visibility: "public",
      published_at: Time.current
    )

    # Should have content source after creation (callback runs)
    assert ContentSource.exists?(source_url: "garryslist://posts/#{post.id}")

    # Archive the post
    post.archive!

    # Content source should be removed
    assert_not ContentSource.exists?(source_url: "garryslist://posts/#{post.id}")
  end

  test "removes from RAG when destroyed" do
    post = Post.create!(
      title: "Destroy Test Post",
      slug: "test-post-destroy-#{SecureRandom.hex(4)}",
      content: "Test content.",
      author: @author,
      status: "published",
      visibility: "public",
      published_at: Time.current
    )

    post_id = post.id
    assert ContentSource.exists?(source_url: "garryslist://posts/#{post_id}")

    # Destroy the post
    post.destroy

    # Content source should be removed
    assert_not ContentSource.exists?(source_url: "garryslist://posts/#{post_id}")
  end

  test "re-syncs when content changes while published" do
    post = Post.create!(
      title: "Content Change Test Post",
      slug: "test-post-content-change-#{SecureRandom.hex(4)}",
      content: "Original content.",
      author: @author,
      status: "published",
      visibility: "public",
      published_at: Time.current
    )

    source = ContentSource.find_by(source_url: "garryslist://posts/#{post.id}")
    original_hash = source.content_hash

    # Update content
    post.update!(content: "Updated content that is different.")

    source.reload
    assert_not_equal original_hash, source.content_hash, "Content hash should change after update"
  end
end
