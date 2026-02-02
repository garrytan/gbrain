require "test_helper"

# RAG smoke tests - run with API_SMOKE=1
# Usage: API_SMOKE=1 bin/rails test test/smoke/rag_test.rb
class RagTest < ActiveSupport::TestCase
  setup do
    skip "Skipping smoke test (set API_SMOKE=1 to run)" unless ENV["API_SMOKE"]
    EmbeddingService.unstub(:embed)
    EmbeddingService.unstub(:embed_batch)
  end

  test "rag search returns results for political query" do
    results = ContentChunk.search("housing policy", limit: 5)
    assert results.any?, "Should find chunks for 'housing policy'"
    puts "  [PASS] Search found #{results.count} chunks"
  end

  test "blog posts have chunks after sync" do
    post = Post.published.first
    skip "No published posts" unless post

    source = ContentSource.find_by("metadata->>'post_id' = ?", post.id.to_s)
    if source
      assert source.content_chunks.any?, "Published post should have chunks"
      puts "  [PASS] Post '#{post.title.truncate(40)}' has #{source.content_chunks.count} chunks"
    else
      skip "Post not synced to RAG"
    end
  end

  test "content media with text can be indexed" do
    media = ContentMedia.joins(:content_source)
                        .where(content_sources: { garrylist_worthy: true })
                        .where.not(extracted_text: [nil, ""])
                        .first
    skip "No worthy media with text" unless media

    indexer = ContentMediaIndexer.new
    indexer.index_one(media)

    assert media.content_chunks.any?, "Media should have chunks after indexing"
    puts "  [PASS] Media #{media.id} (#{media.media_type}) has #{media.content_chunks.count} chunks"
  end

  test "recent published posts are searchable" do
    # Find a recent published post
    recent_post = Post.published.where("published_at > ?", 30.days.ago).first
    skip "No recent published posts" unless recent_post

    # Ensure it's synced
    source = ContentSource.find_by("metadata->>'post_id' = ?", recent_post.id.to_s)
    if source.nil?
      BlogPostRagService.sync_post(recent_post)
      source = ContentSource.find_by("metadata->>'post_id' = ?", recent_post.id.to_s)
    end

    skip "Could not sync post to RAG" unless source&.content_chunks&.any?

    # Search for a term from the post title
    search_term = recent_post.title.split.first(3).join(" ")
    results = ContentChunk.search(search_term, limit: 10)

    matching = results.select { |c| c.content_source_id == source.id }
    assert matching.any?, "Should find chunks from '#{recent_post.title.truncate(40)}' when searching '#{search_term}'"
    puts "  [PASS] Found #{matching.count} matching chunks for post '#{recent_post.title.truncate(40)}'"
  end
end
