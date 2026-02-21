require "test_helper"

class BlogPostRagServiceTest < ActiveSupport::TestCase
  setup do
    @author = users(:admin_user)
    # Create post as draft first to avoid auto-sync callback
    # Permaslug is auto-created from title by after_create callback
    @post = Post.create!(
      title: "Test Blog Post for RAG #{SecureRandom.hex(4)}",
      content: "This is a test blog post about housing policy and YIMBY advocacy in San Francisco.",
      author: @author,
      status: "draft",
      visibility: "public"
    )
  end

  teardown do
    # Clean up test content sources (both old and new URL formats)
    ContentSource.where("source_url LIKE ?", "garryslist://posts/%").destroy_all
    ContentSource.where("source_url LIKE ?", "https://garryslist.org/posts/test-blog-post-rag-%").destroy_all
    ContentSource.where("source_url LIKE ?", "https://garryslist.org/posts/another-test-post%").destroy_all
    Permaslug.where("slug LIKE ?", "test-blog-post-rag-%").find_each { |p| p.post&.destroy }
    Permaslug.where("slug LIKE ?", "another-test-post%").find_each { |p| p.post&.destroy }
  end

  def post_url(post)
    "https://garryslist.org/posts/#{post.slug}"
  end

  test "syncs published post to content source" do
    # Publish the post (this won't auto-sync because we're calling service directly)
    @post.update_columns(status: "published", published_at: Time.current)

    result = BlogPostRagService.sync_post(@post)

    assert_equal :synced, result

    source = ContentSource.find_by(source_url: "#{post_url(@post)}")
    assert_not_nil source
    assert_equal "blog_post", source.source_type
    assert_equal @post.title, source.title
    assert_includes source.raw_content, @post.title
    assert source.content_chunks.any?, "Should have created content chunks"
  end

  test "sets garrylist_worthy true on ContentSource" do
    @post.update_columns(status: "published", published_at: Time.current)

    BlogPostRagService.sync_post(@post)

    source = ContentSource.find_by(source_url: "#{post_url(@post)}")
    assert source.garrylist_worthy?, "Blog post ContentSource should be marked worthy"
  end

  test "skips unpublished posts" do
    # Post is already draft from setup
    result = BlogPostRagService.sync_post(@post)

    assert_equal :skipped, result
    source = ContentSource.find_by(source_url: "#{post_url(@post)}")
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
    source = ContentSource.find_by(source_url: "#{post_url(@post)}")
    original_hash = source.content_hash
    original_updated_at = source.updated_at

    # Wait a tiny bit to ensure timestamp changes
    sleep 0.01

    # Change content (using update_columns to bypass callback which now uses async job)
    @post.content = "Updated content about transit and public safety that is significantly different."
    @post.save!

    # Explicitly re-sync (simulating what the job would do)
    BlogPostRagService.sync_post(@post)

    source.reload
    # Verify the content hash changed (proving re-sync happened)
    assert_not_equal original_hash, source.content_hash, "Content hash should change after update"
    assert source.updated_at > original_updated_at, "Source should be updated"
  end

  test "removes post from RAG" do
    # Publish and sync first
    @post.update_columns(status: "published", published_at: Time.current)
    BlogPostRagService.sync_post(@post)
    assert ContentSource.exists?(source_url: "#{post_url(@post)}")

    # Remove
    result = BlogPostRagService.new(@post).remove

    assert_equal :removed, result
    assert_not ContentSource.exists?(source_url: "#{post_url(@post)}")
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
      title: "Another Test Post #{SecureRandom.hex(4)}",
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
      assert word_count <= AppConstants.chunk_size + 10, "Chunks should not exceed chunk size significantly"
    end
  end

  test "creates embeddings for chunks" do
    # Skip if no API key (will be tested in integration tests)
    skip "Skipping embedding test - requires API key" unless Rails.application.credentials.dig(:openai, :api_key)

    # Publish post first
    @post.update_columns(status: "published", published_at: Time.current)

    BlogPostRagService.sync_post(@post)
    source = ContentSource.find_by(source_url: "#{post_url(@post)}")

    assert_not_nil source, "Source should be created"
    source.content_chunks.each do |chunk|
      assert chunk.embedding.present?, "Each chunk should have an embedding"
    end
  end

  test "updates same ContentSource when title/slug changes" do
    @post.update_columns(status: "published", published_at: Time.current)
    BlogPostRagService.sync_post(@post)

    original_source = ContentSource.find_by("metadata->>'post_id' = ?", @post.id.to_s)
    original_id = original_source.id
    original_url = original_source.source_url

    # Change title (triggers new permaslug)
    @post.update!(title: "Completely New Title #{SecureRandom.hex(4)}")
    BlogPostRagService.sync_post(@post)

    # Same ContentSource, updated URL
    source = ContentSource.find_by("metadata->>'post_id' = ?", @post.id.to_s)
    assert_equal original_id, source.id, "Should be same ContentSource record"
    assert_not_equal original_url, source.source_url, "URL should be updated to new slug"

    # No orphan
    assert_nil ContentSource.find_by(source_url: original_url), "Old URL should not exist as orphan"
  end

  # ─────────────────────────────────────────────────────────
  # ai_readable_content / structured_content body
  # ─────────────────────────────────────────────────────────

  test "syncs structured_content body to raw_content" do
    # THE test that would have caught the original bug:
    # BlogPostRagService was reading ActionText (empty) instead of Post#body
    body_text = "This is a long blog post about housing policy in San Francisco. " * 10
    post = Post.create!(
      title: "Structured Body Test #{SecureRandom.hex(4)}",
      content: "",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: { "body" => body_text }
    )
    post.update_columns(status: "published", published_at: Time.current)

    BlogPostRagService.sync_post(post)

    source = ContentSource.find_by("metadata->>'post_id' = ?", post.id.to_s)
    assert_not_nil source, "Should create a ContentSource"
    assert source.raw_content.length >= 200, "raw_content should include full body (got #{source.raw_content.length} chars)"
    assert_includes source.raw_content, body_text.first(50)
    assert_includes source.raw_content, post.title
  ensure
    ContentSource.where("source_url LIKE ?", "%structured-body-test%").destroy_all
    post&.destroy
  end

  test "skips post with nil body and nil ActionText" do
    post = Post.create!(
      title: "Empty Body Test #{SecureRandom.hex(4)}",
      content: "",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: {}
    )
    post.update_columns(status: "published", published_at: Time.current)

    result = BlogPostRagService.sync_post(post)
    assert_equal :skipped, result
  ensure
    post&.destroy
  end

  test "post_body_text prefers structured_content body" do
    body_text = "This is the structured content body for testing."
    post = Post.create!(
      title: "Priority Test #{SecureRandom.hex(4)}",
      content: "",
      author: @author,
      status: "draft",
      visibility: "public",
      structured_content: { "body" => body_text }
    )

    service = BlogPostRagService.new(post)
    result = service.send(:post_body_text)
    assert_equal body_text, result
  ensure
    post&.destroy
  end

  test "force_rebuild bypasses content_hash check" do
    @post.update_columns(status: "published", published_at: Time.current)
    BlogPostRagService.sync_post(@post)

    source = ContentSource.find_by("metadata->>'post_id' = ?", @post.id.to_s)
    source.content_chunks.destroy_all

    # Normal sync skips (content unchanged)
    assert_equal :skipped, BlogPostRagService.sync_post(@post)
    assert_equal 0, source.reload.content_chunks.count, "Normal sync should skip"

    # Force rebuild works
    assert_equal :synced, BlogPostRagService.new(@post).sync(force_rebuild: true)
    assert source.reload.content_chunks.any?, "Force rebuild should create chunks"
  end
end
