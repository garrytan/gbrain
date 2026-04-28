require "test_helper"

# End-to-end coverage proving that the per-newsroom RAG/bundle scoping work in
# PR 942 stays leak-free: queries originating from one newsroom's code path
# never return another newsroom's ContentSources or ContentBundles.
#
# Each test sets up identical "twin" data in both Garry's List and Root Access
# (same vector embedding, same source_url shape, different newsroom_id), then
# asserts the query returns only the newsroom-matching record.
class CrossNewsroomIsolationTest < ActiveSupport::TestCase
  setup do
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)

    # Identical embedding so vector ranking can't be the differentiator —
    # only the newsroom filter should determine which chunk is returned.
    @aligned = make_embedding(1.0)
    EmbeddingService.stubs(:embed).returns(@aligned)

    @gl_source = ContentSource.create!(
      source_url: "https://example.com/cross-newsroom-gl-#{SecureRandom.hex(4)}",
      source_type: :article,
      newsroom: @gl,
      garrylist_worthy: true,
      title: "GL twin article",
      raw_content: "GL content"
    )
    @gl_chunk = @gl_source.content_chunks.create!(
      chunk_text: "cross-newsroom-test-gl",
      chunk_position: 0,
      embedding: @aligned
    )

    @ra_source = ContentSource.create!(
      source_url: "https://example.com/cross-newsroom-ra-#{SecureRandom.hex(4)}",
      source_type: :article,
      newsroom: @ra,
      garrylist_worthy: true,
      title: "RA twin article",
      raw_content: "RA content"
    )
    @ra_chunk = @ra_source.content_chunks.create!(
      chunk_text: "cross-newsroom-test-ra",
      chunk_position: 0,
      embedding: @aligned
    )
  end

  teardown do
    # Delete in FK-safe order: items + chunks → bundles → sources. The bundle
    # discovery and promotion tests build ContentBundleItems and ContentBundles
    # that reference the test ContentSources, so a naive delete_all on
    # content_sources blows up with PG::ForeignKeyViolation.
    src_ids = ContentSource.where("source_url LIKE ?", "https://example.com/cross-newsroom-%").pluck(:id)
    bundle_ids = ContentBundle.where(root_content_source_id: src_ids).pluck(:id)
    ContentBundleItem.where(content_bundle_id: bundle_ids).delete_all
    ContentBundleItem.where(content_source_id: src_ids).delete_all
    ContentChunk.where(content_source_id: src_ids).delete_all
    ContentBundle.where(id: bundle_ids).delete_all
    ContentSource.where(id: src_ids).delete_all
  end

  # ─── ContentChunk.search ───────────────────────────────────

  test "ContentChunk.search(newsroom: gl) excludes RA chunks" do
    results = ContentChunk.search("anything", limit: 10, newsroom: @gl)

    chunk_ids = results.map(&:id)
    assert_includes chunk_ids, @gl_chunk.id
    refute_includes chunk_ids, @ra_chunk.id, "GL-scoped search returned an RA chunk — cross-newsroom leak"
  end

  test "ContentChunk.search(newsroom: ra) excludes GL chunks" do
    results = ContentChunk.search("anything", limit: 10, newsroom: @ra)

    chunk_ids = results.map(&:id)
    assert_includes chunk_ids, @ra_chunk.id
    refute_includes chunk_ids, @gl_chunk.id, "RA-scoped search returned a GL chunk — cross-newsroom leak"
  end

  test "ContentChunk.search without newsroom: kwarg returns both (back-compat)" do
    results = ContentChunk.search("anything", limit: 10)

    chunk_ids = results.map(&:id)
    assert_includes chunk_ids, @gl_chunk.id
    assert_includes chunk_ids, @ra_chunk.id
  end

  test "ContentChunk.search intersects newsroom: with explicit source_scope" do
    # Caller passes a custom scope (e.g., articles only). Newsroom intersect
    # must apply on top, not replace.
    custom_scope = ContentSource.where(source_type: "article")
    results = ContentChunk.search("anything", limit: 10, source_scope: custom_scope, newsroom: @gl)

    chunk_ids = results.map(&:id)
    assert_includes chunk_ids, @gl_chunk.id
    refute_includes chunk_ids, @ra_chunk.id
  end

  # ─── PostWriterTools::SearchKnowledgeTool ──────────────────

  test "PostWriterTools::SearchKnowledgeTool scopes to the post's newsroom" do
    ra_post = Post.create!(
      title: "RA post",
      newsroom: @ra,
      author: @ra.default_author || User.find_by(email_address: User::GARRY_TAN_EMAIL),
      status: :draft
    )

    # Stub hybrid_search so we can introspect the kwargs the tool used.
    captured = {}
    ContentChunk.stubs(:hybrid_search).with do |query, **opts|
      captured[:query] = query
      captured[:newsroom] = opts[:newsroom]
      true
    end.returns([])

    tool = PostWriterTools::SearchKnowledgeTool.new(user: ra_post.author, post: ra_post)
    tool.call("query" => "housing")

    assert_equal "housing", captured[:query]
    assert_equal @ra, captured[:newsroom], "post writer tool must scope hybrid_search to the post's newsroom"
  end

  # ─── RelatedBundleDiscovery ────────────────────────────────

  test "RelatedBundleDiscovery only returns bundles from the same newsroom" do
    shared_url = "https://example.com/cross-newsroom-related-shared-#{SecureRandom.hex(4)}"

    gl_shared_source = ContentSource.create!(
      source_url: "#{shared_url}-gl", source_type: :article, newsroom: @gl,
      title: "GL shared", garrylist_worthy: true
    )
    ra_shared_source = ContentSource.create!(
      source_url: "#{shared_url}-ra", source_type: :article, newsroom: @ra,
      title: "RA shared", garrylist_worthy: true
    )

    # GL "current" bundle. Source overlap candidate must come from same newsroom.
    gl_current = ContentBundle.create!(
      newsroom: @gl, root_content_source: @gl_source, bundle_type: :single,
      topic_summary: "GL topic", embedding: @aligned
    )
    ContentBundleItem.create!(content_bundle: gl_current, content_source: @gl_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: gl_current, content_source: gl_shared_source, role: :linked_article, position: 1)

    # GL related bundle that shares gl_shared_source
    gl_related_root = ContentSource.create!(
      source_url: "https://example.com/cross-newsroom-related-gl-root-#{SecureRandom.hex(4)}",
      source_type: :tweet, newsroom: @gl, title: "GL related root", garrylist_worthy: true
    )
    gl_related = ContentBundle.create!(
      newsroom: @gl, root_content_source: gl_related_root, bundle_type: :single,
      topic_summary: "GL related topic", embedding: @aligned
    )
    ContentBundleItem.create!(content_bundle: gl_related, content_source: gl_related_root, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: gl_related, content_source: gl_shared_source, role: :linked_article, position: 1)

    # RA bundle that ALSO shares an article (different content_source row but
    # same overlap pattern). Must NOT appear in GL's discovery.
    ra_related = ContentBundle.create!(
      newsroom: @ra, root_content_source: @ra_source, bundle_type: :single,
      topic_summary: "RA related topic", embedding: @aligned
    )
    ContentBundleItem.create!(content_bundle: ra_related, content_source: @ra_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: ra_related, content_source: ra_shared_source, role: :linked_article, position: 1)

    discovery = RelatedBundleDiscovery.new(gl_current)
    overlap = discovery.send(:find_by_source_overlap)
    semantic = discovery.send(:find_by_semantic_similarity)

    overlap_ids = overlap.map(&:id)
    semantic_ids = semantic.map(&:id)
    refute_includes overlap_ids, ra_related.id, "source-overlap discovery leaked RA bundle into GL search"
    refute_includes semantic_ids, ra_related.id, "semantic-similarity discovery leaked RA bundle into GL search"
  end

  # ─── BundlePromotionEvaluator ──────────────────────────────

  test "BundlePromotionEvaluator only considers same-newsroom candidates" do
    gl_worthy = ContentBundle.create!(
      newsroom: @gl, root_content_source: @gl_source, bundle_type: :single,
      post_worthy: true, topic_summary: "GL worthy", embedding: @aligned,
      worthiness_evaluated_at: Time.current
    )

    # GL not-worthy candidate that should be eligible
    gl_root = ContentSource.create!(
      source_url: "https://example.com/cross-newsroom-promo-gl-#{SecureRandom.hex(4)}",
      source_type: :tweet, newsroom: @gl, title: "GL not worthy", garrylist_worthy: false
    )
    gl_candidate = ContentBundle.create!(
      newsroom: @gl, root_content_source: gl_root, bundle_type: :single,
      post_worthy: false, topic_summary: "GL candidate topic", embedding: @aligned,
      worthiness_evaluated_at: Time.current
    )

    # RA not-worthy candidate (must be excluded — different newsroom)
    ra_root = ContentSource.create!(
      source_url: "https://example.com/cross-newsroom-promo-ra-#{SecureRandom.hex(4)}",
      source_type: :tweet, newsroom: @ra, title: "RA not worthy", garrylist_worthy: false
    )
    ra_candidate = ContentBundle.create!(
      newsroom: @ra, root_content_source: ra_root, bundle_type: :single,
      post_worthy: false, topic_summary: "RA candidate topic", embedding: @aligned,
      worthiness_evaluated_at: Time.current
    )

    evaluator = BundlePromotionEvaluator.new(gl_worthy)
    candidates = evaluator.send(:find_candidates)
    candidate_ids = candidates.map(&:id)

    assert_includes candidate_ids, gl_candidate.id
    refute_includes candidate_ids, ra_candidate.id, "promotion evaluator leaked RA bundle into GL evaluation"
  end

  # ─── Channel.find_for_issue scoping (chat tools + memory extractor) ───

  test "Channel.find_for_issue scopes lookups by newsroom" do
    # Two channels with the same name (different newsrooms) — the whole point
    # of newsroom-scoped resolution is that the exact-match lookup picks the
    # in-newsroom row, not the other one. Use a unique random name so we
    # don't collide with the channels.yml fixtures.
    name = "x-newsroom-iso-#{SecureRandom.hex(3)}"
    gl_channel = Channel.create!(
      name: "#{name}-gl",
      display_name: name,
      channel_type: :issue,
      newsroom: @gl
    )
    ra_channel = Channel.create!(
      name: "#{name}-ra",
      display_name: name,
      channel_type: :issue,
      newsroom: @ra
    )

    # display_name match (the second branch of find_for_issue) is what the
    # test pins down — exact-name match has different semantics here.
    found_gl = Channel.find_for_issue(name, newsroom: @gl)
    found_ra = Channel.find_for_issue(name, newsroom: @ra)

    assert_equal gl_channel, found_gl
    assert_equal ra_channel, found_ra

    # Without newsroom: kwarg, behavior is global (back-compat). Either of the
    # two channels can win — we just assert the global lookup still returns
    # one of ours, not nil.
    found_global = Channel.find_for_issue(name)
    assert [gl_channel, ra_channel].include?(found_global), "global lookup should still resolve to one of the test channels"
  ensure
    gl_channel&.destroy
    ra_channel&.destroy
  end

  test "ChatTools::SaveMemoryTool scopes channel lookup by newsroom" do
    captured = {}
    Channel.stubs(:find_for_issue).with do |name, **opts|
      captured[:name] = name
      captured[:newsroom] = opts[:newsroom]
      true
    end.returns(nil)

    tool = ChatTools::SaveMemoryTool.new(user: users(:garry_tan), newsroom: @ra)
    tool.send(:find_channel_for_memory, { "channel_name" => "Housing" })

    assert_equal "Housing", captured[:name]
    assert_equal @ra, captured[:newsroom], "SaveMemoryTool must pass its newsroom into Channel.find_for_issue"
  end

  test "ChatTools::UpdateProfileTool scopes channel lookup by newsroom" do
    captured = {}
    Channel.stubs(:find_for_issue).with do |name, **opts|
      captured[:name] = name
      captured[:newsroom] = opts[:newsroom]
      true
    end.returns(nil)

    tool = ChatTools::UpdateProfileTool.new(user: users(:garry_tan), newsroom: @ra)
    tool.send(:sync_issue_to_channel_preference, issue: "Housing", stance: "support", reasoning: "test", confidence: 1.0)

    assert_equal "Housing", captured[:name]
    assert_equal @ra, captured[:newsroom]
  end

  test "ApplicationMemoryExtractor pins channel lookup to default newsroom" do
    captured_newsroom = nil
    Channel.stubs(:find_for_issue).with do |_name, **opts|
      captured_newsroom = opts[:newsroom]
      true
    end.returns(nil)

    user = users(:garry_tan)
    extractor = ApplicationMemoryExtractor.new(user)
    extractor.send(:find_channel, "Housing", "issue", "housing policy")

    assert_equal Newsroom.default, captured_newsroom,
      "membership applications are GL-only by domain — channel lookup must pin to Newsroom.default"
  end

  # ─── scope_to_newsroom guard ───

  test "ContentChunk.scope_to_newsroom raises on nil newsroom" do
    assert_raises(ArgumentError) do
      ContentChunk.scope_to_newsroom(nil, nil)
    end
  end
end
