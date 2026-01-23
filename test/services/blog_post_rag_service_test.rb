require "test_helper"

class BlogPostRagServiceTest < ActiveSupport::TestCase
  setup do
    @author = users(:admin_user)
    # Create post as draft first to avoid auto-sync callback
    @post = Post.create!(
      title: "Test Blog Post for RAG",
      slug: "test-blog-post-rag-#{SecureRandom.hex(4)}",
      content: "This is a test blog post about housing policy and YIMBY advocacy in San Francisco.",
      author: @author,
      status: "draft",
      visibility: "public"
    )
  end

  teardown do
    # Clean up test content sources
    ContentSource.where("source_url LIKE ?", "garryslist://posts/%").destroy_all
    Post.where("slug LIKE ?", "test-blog-post-rag-%").destroy_all
    Post.where(slug: ["another-test-post"]).destroy_all
  end

  test "syncs published post to content source" do
    # Publish the post (this won't auto-sync because we're calling service directly)
    @post.update_columns(status: "published", published_at: Time.current)

    result = BlogPostRagService.sync_post(@post)

    assert_equal :synced, result

    source = ContentSource.find_by(source_url: "garryslist://posts/#{@post.id}")
    assert_not_nil source
    assert_equal "blog_post", source.source_type
    assert_equal @post.title, source.title
    assert_includes source.raw_content, @post.title
    assert source.content_chunks.any?, "Should have created content chunks"
  end

  test "skips unpublished posts" do
    # Post is already draft from setup
    result = BlogPostRagService.sync_post(@post)

    assert_equal :skipped, result
    source = ContentSource.find_by(source_url: "garryslist://posts/#{@post.id}")
    assert_nil source
  end

  test "skips unchanged posts" do
    # Publish post first
    @post.update_columns(status: "published", published_at: Time.current)

    # First sync
    BlogPostRagService.sync_post(@post)

    # Second sync without changes
    result = BlogPostRagService.sync_post(@post)

    assert_equal :skipped, result
  end

  test "re-syncs when content changes" do
    # Publish post first
    @post.update_columns(status: "published", published_at: Time.current)

    # First sync
    BlogPostRagService.sync_post(@post)
    source = ContentSource.find_by(source_url: "garryslist://posts/#{@post.id}")
    original_hash = source.content_hash
    original_updated_at = source.updated_at

    # Wait a tiny bit to ensure timestamp changes
    sleep 0.01

    # Change content - the Post model callback will auto-sync
    @post.content = "Updated content about transit and public safety that is significantly different."
    @post.save!

    source.reload
    # Verify the content hash changed (proving re-sync happened)
    assert_not_equal original_hash, source.content_hash, "Content hash should change after update"
    assert source.updated_at > original_updated_at, "Source should be updated"
  end

  test "removes post from RAG" do
    # Publish and sync first
    @post.update_columns(status: "published", published_at: Time.current)
    BlogPostRagService.sync_post(@post)
    assert ContentSource.exists?(source_url: "garryslist://posts/#{@post.id}")

    # Remove
    result = BlogPostRagService.new(@post).remove

    assert_equal :removed, result
    assert_not ContentSource.exists?(source_url: "garryslist://posts/#{@post.id}")
  end

  test "returns not_found when removing non-existent post" do
    new_post = Post.new(id: 999999)
    result = BlogPostRagService.new(new_post).remove

    assert_equal :not_found, result
  end

  test "sync_all syncs all published posts" do
    # Clear any existing content sources from blog posts
    ContentSource.where(source_type: :blog_post).destroy_all

    # Publish our test post
    @post.update_columns(status: "published", published_at: Time.current)

    # Create another published post (using update_columns to bypass callbacks)
    another_post = Post.create!(
      title: "Another Test Post",
      slug: "another-test-post-#{SecureRandom.hex(4)}",
      content: "More content about ballot measures.",
      author: @author,
      status: "draft",
      visibility: "public"
    )
    another_post.update_columns(status: "published", published_at: Time.current)

    results = BlogPostRagService.sync_all

    assert results[:synced] >= 2, "Should have synced at least 2 posts, got: #{results.inspect}"
    assert_equal 0, results[:failed]
  end

  test "chunks text correctly" do
    service = BlogPostRagService.new(@post)
    long_content = ("word " * 500).strip

    chunks = service.send(:chunk_text, long_content)

    assert chunks.length > 1, "Should create multiple chunks for long content"
    chunks.each do |chunk|
      word_count = chunk.split.length
      assert word_count <= BlogPostRagService::CHUNK_SIZE + 10, "Chunks should not exceed chunk size significantly"
    end
  end

  test "creates embeddings for chunks" do
    # Skip if no API key (will be tested in integration tests)
    skip "Skipping embedding test - requires API key" unless Rails.application.credentials.dig(:openai, :api_key)

    # Publish post first
    @post.update_columns(status: "published", published_at: Time.current)

    BlogPostRagService.sync_post(@post)
    source = ContentSource.find_by(source_url: "garryslist://posts/#{@post.id}")

    assert_not_nil source, "Source should be created"
    source.content_chunks.each do |chunk|
      assert chunk.embedding.present?, "Each chunk should have an embedding"
    end
  end
end
