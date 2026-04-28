class ContentChunk < ApplicationRecord
  # == Data Documentation ==
  # Text fragment with pgvector embedding for RAG retrieval. Created by TextChunker.
  #
  # == Key Columns ==
  # chunk_position: integer (nullable).
  # chunk_text: text.
  # content_source_id: integer.
  # embedded_at: datetime (nullable).
  # embedding: vector (nullable).
  # token_count: integer (nullable).
  # content_media_id: integer (nullable).

  belongs_to :content_source
  belongs_to :content_media, optional: true
  has_neighbors :embedding

  validates :chunk_text, presence: true

  scope :embedded, -> { where.not(embedding: nil) }
  scope :ordered, -> { order(:chunk_position) }

  INTEREST_BOOST = 0.003
  MIN_CHUNK_TOKENS = 15

  # Split text into overlapping chunks for RAG embedding.
  # Delegates to TextChunker for recursive delimiter-aware splitting.
  # Shared by ContentIngestionService, ContentMediaIndexer, and BlogPostRagService.
  def self.chunk_text(text)
    TextChunker.chunk(text)
  end

  # Search for similar chunks using vector similarity.
  #
  #   search(query, embedding:, source_scope:)
  #     │
  #     ├─ embed query (or use pre-computed embedding:)
  #     ├─ optional: constrain to source_scope (ActiveRecord relation)
  #     ├─ nearest_neighbors (fetch extra for filtering headroom)
  #     │
  #     ├─ FILTER: distance <= threshold (1.0 cosine, permissive)
  #     ├─ FILTER: non-published blog posts
  #     ├─ DEDUP:  group by content_source_id, keep closest
  #     ├─ LOG:    distances for tuning telemetry
  #     │
  #     ├─ optional: re-rank by affinity_score
  #     └─ return first(limit)
  #
  def self.search(query = nil, embedding: nil, limit: 5, weight_by_affinity: false, source_scope: nil, exclude_source_ids: nil, newsroom: nil)
    query_embedding = embedding || EmbeddingService.embed(query)
    return none if query_embedding.nil?

    source_scope = scope_to_newsroom(source_scope, newsroom) if newsroom

    threshold = AppConstants.rag_distance_threshold

    # Fetch extra to account for filtering, dedup, and threshold
    fetch_limit = (weight_by_affinity ? limit * 3 : limit) * 3

    base = if source_scope
      where(content_source_id: source_scope.select(:id))
    else
      all
    end

    chunks = base.nearest_neighbors(:embedding, query_embedding, distance: "cosine")
      .includes(content_source: [:organization, { publication: :organization }])
      .limit(fetch_limit)

    results = chunks.to_a

    # Log distances for threshold tuning
    if results.any?
      distances = results.map(&:neighbor_distance)
      Rails.logger.info(
        "[RAG Search] query=#{query&.truncate(60) || '(embedding)'} " \
        "results=#{results.size} " \
        "scoped=#{source_scope ? 'yes' : 'no'} " \
        "distances=[#{distances.first(5).map { |d| d.round(4) }.join(', ')}] " \
        "min=#{distances.min&.round(4)} max=#{distances.max&.round(4)}"
      )
    end

    # Filter by distance threshold
    results.select! { |chunk| chunk.neighbor_distance <= threshold }

    # Exclude specific sources (e.g., bundle sources + self during research)
    if exclude_source_ids.present?
      exclude_set = Set.new(Array(exclude_source_ids))
      results.reject! { |chunk| exclude_set.include?(chunk.content_source_id) }
    end

    results = filter_published_blog_posts(results)
    results = dedup_by_source(results)
    results = dedup_by_publication(results)

    return results.first(limit) unless weight_by_affinity

    # Re-rank by affinity_score when requested
    results.sort_by do |chunk|
      score = chunk.content_source.affinity_score || 0
      [-score, chunk.neighbor_distance]
    end.first(limit)
  end

  # Hybrid search: fuses tsvector keyword search with pgvector semantic search
  # via Reciprocal Rank Fusion (RRF).
  #
  #   hybrid_search(query, user:)
  #     │
  #     ├─ EmbeddingService.embed(query)  [may fail → graceful degradation]
  #     │         │
  #     │    ┌────┴─────────────────────┐
  #     │    │                          │
  #     │  List 1: VECTOR             List 2: KEYWORD
  #     │  ContentChunk.search()      content_sources.search_vector
  #     │  (HNSW cosine distance)     @@ websearch_to_tsquery
  #     │  → ranked chunks            → ranked source IDs
  #     │    │                          │
  #     │    │                        load best chunk per source
  #     │    │                        (nearest_neighbors or chunk_position: 0)
  #     │    │                          │
  #     │    └────┬─────────────────────┘
  #     │         │
  #     │  ContentRelevanceService.rrf_merge([list1, list2])
  #     │         │
  #     │  if user: interest embedding boost
  #     │    cached_interest_embeddings(user) → Rails.cache
  #     │    max cosine similarity to any interest → additive boost
  #     │         │
  #     │  sort by score desc → take top N
  #     │         ▼
  #     │  Array[ContentChunk]
  #
  def self.hybrid_search(query, embedding: nil, limit: 5, source_scope: nil,
                         exclude_source_ids: nil, user: nil, newsroom: nil)
    source_scope = scope_to_newsroom(source_scope, newsroom) if newsroom

    query_embedding = embedding || EmbeddingService.embed(query)

    ranked_lists = []

    # List 1: Vector search (requires embedding)
    if query_embedding
      vector_results = search(
        embedding: query_embedding, limit: limit * 2,
        source_scope: source_scope, exclude_source_ids: exclude_source_ids
      )
      ranked_lists << vector_results.to_a if vector_results.any?
    end

    # List 2: Keyword search (always works, no embedding needed)
    keyword_results = keyword_search_chunks(
      query,
      query_embedding: query_embedding,
      limit: limit * 2,
      source_scope: source_scope,
      exclude_source_ids: exclude_source_ids
    )
    ranked_lists << keyword_results if keyword_results.any?

    return [] if ranked_lists.empty?

    # RRF merge (works with 1 or 2 lists)
    rrf_scores = ContentRelevanceService.rrf_merge(ranked_lists)

    # Personalization boost via user interest embeddings
    apply_interest_boost(rrf_scores, user) if user

    merged = rrf_scores
      .sort_by { |_, score| -score }
      .first(limit * 2)
      .map(&:first)

    merged = cosine_dedup(merged)
    merged = dedup_by_publication(merged)
    merged = enforce_type_diversity(merged)
    merged.first(limit)
  end

  # Multi-query expansion: generate alternative queries, search each, RRF merge.
  # Drop-in replacement for hybrid_search when multi_query is enabled.
  def self.expanded_hybrid_search(query, embedding: nil, limit: 5, source_scope: nil,
                                   exclude_source_ids: nil, user: nil, newsroom: nil)
    source_scope = scope_to_newsroom(source_scope, newsroom) if newsroom

    queries = QueryExpansionService.expand(query)

    # Batch embed all queries in one API call
    all_embeddings = EmbeddingService.embed_batch(queries)
    return [] if all_embeddings.nil? || all_embeddings.empty?

    # Search with each query, collect ranked lists
    ranked_lists = queries.zip(all_embeddings).filter_map do |q, emb|
      next if emb.nil?
      results = hybrid_search(q, embedding: emb, limit: limit * 2,
                              source_scope: source_scope,
                              exclude_source_ids: exclude_source_ids,
                              user: user)
      results if results.any?
    end

    return [] if ranked_lists.empty?
    return ranked_lists.first.first(limit) if ranked_lists.size == 1

    # RRF merge all result lists
    rrf_scores = ContentRelevanceService.rrf_merge(ranked_lists)
    merged = rrf_scores
      .sort_by { |_, score| -score }
      .first(limit * 2)
      .map(&:first)

    # Post-merge dedup and diversity
    merged = cosine_dedup(merged)
    merged = dedup_by_publication(merged)
    merged = enforce_type_diversity(merged)
    merged.first(limit)
  end

  # Remove near-duplicate chunks from results using cosine similarity.
  # Keeps chunks ordered, drops later chunks with similarity > threshold to any kept chunk.
  COSINE_DEDUP_THRESHOLD = 0.85

  def self.cosine_dedup(chunks, threshold: COSINE_DEDUP_THRESHOLD)
    return chunks if chunks.size <= 1

    kept = []
    chunks.each do |chunk|
      next if chunk.embedding.nil?

      is_dup = kept.any? do |kept_chunk|
        next false if kept_chunk.embedding.nil?
        cosine_similarity(chunk.embedding, kept_chunk.embedding) >= threshold
      end

      kept << chunk unless is_dup
    end

    kept
  end

  # Enforce source type diversity: no single type exceeds 60% of results.
  # Preserves overall ranking order.
  MAX_TYPE_RATIO = 0.6

  def self.enforce_type_diversity(chunks, max_ratio: MAX_TYPE_RATIO)
    return chunks if chunks.size <= 2

    max_per_type = (chunks.size * max_ratio).ceil
    type_counts = Hash.new(0)

    chunks.select do |chunk|
      stype = chunk.content_source.source_type
      if type_counts[stype] < max_per_type
        type_counts[stype] += 1
        true
      else
        false
      end
    end
  end

  # ─────────────────────────────────────────────────────────
  # Shared helpers (used by search and hybrid_search)
  # ─────────────────────────────────────────────────────────

  # Filter out blog_post sources where the Post isn't published.
  def self.filter_published_blog_posts(chunks)
    chunks.select do |chunk|
      source = chunk.content_source
      if source.source_type == "blog_post"
        post_id = source.metadata&.dig("post_id")
        post_id && Post.find_by(id: post_id)&.published?
      else
        true
      end
    end
  end

  # Deduplicate chunks by content_source_id — keep closest chunk per source.
  # Requires neighbor_distance to be set (from nearest_neighbors query).
  def self.dedup_by_source(chunks)
    chunks
      .group_by(&:content_source_id)
      .values
      .map { |group| group.min_by(&:neighbor_distance) }
      .sort_by(&:neighbor_distance)
  end

  # Cap results per publication to prevent source monoculture.
  # Different articles from the same publication (e.g., GrowSF voter guides) have
  # different content_source_ids but same publication_id.
  MAX_PER_PUBLICATION = 2

  def self.dedup_by_publication(chunks, max_per: MAX_PER_PUBLICATION)
    pub_counts = Hash.new(0)
    chunks.select do |chunk|
      pub_id = chunk.content_source&.publication_id
      next true if pub_id.nil?
      pub_counts[pub_id] += 1
      pub_counts[pub_id] <= max_per
    end
  end

  def to_s
    chunk_text.truncate(100)
  end

  # Intersect (or initialize) source_scope with a per-newsroom filter so RAG
  # consumers can express "search this newsroom only" without rebuilding scopes.
  # writing_sample sources are user-scoped (newsroom_id NULL by design) — they
  # are intentionally excluded by the newsroom_id filter.
  #
  # Accepts a Newsroom instance or an integer/string id so callers don't need
  # to reach for `.id` everywhere (SearchService stores @newsroom_id directly).
  # Raises if newsroom is nil — callers should either pass a real newsroom or
  # omit the kwarg entirely. A nil newsroom would translate to
  # `where(newsroom_id: nil)`, which silently matches writing_sample rows
  # only — a confusing failure mode this guard prevents.
  def self.scope_to_newsroom(source_scope, newsroom)
    raise ArgumentError, "scope_to_newsroom called with nil newsroom — pass a Newsroom instance or omit the kwarg entirely" if newsroom.nil?
    base = source_scope || ContentSource.all
    newsroom_id = newsroom.is_a?(Newsroom) ? newsroom.id : newsroom
    base.where(newsroom_id: newsroom_id)
  end

  # ─────────────────────────────────────────────────────────
  # Private helpers for hybrid_search
  # ─────────────────────────────────────────────────────────

  # Keyword search via tsvector on content_sources, then load best chunk per source.
  #
  # Two-step approach:
  #   1. Find matching content_sources via search_vector @@ websearch_to_tsquery
  #   2. Load best chunk per source (nearest_neighbors if embedding available,
  #      else chunk_position: 0)
  #
  # The WHERE clause on content_source_id prevents HNSW index use in step 2,
  # forcing a seq scan. This is intentional — for 10-20 source matches
  # (~100-500 chunks), the seq scan is <5ms.
  def self.keyword_search_chunks(query, query_embedding: nil, limit: 10, source_scope: nil, exclude_source_ids: nil)
    return [] if query.blank?

    # Step 1: Find matching content_sources via tsvector
    base = ContentSource.where(
      "content_sources.search_vector @@ websearch_to_tsquery('english', ?)",
      query
    )

    base = base.where(id: source_scope.select(:id)) if source_scope
    base = base.where.not(id: Array(exclude_source_ids)) if exclude_source_ids.present?

    # Rank by ts_rank, take top sources
    quoted_query = connection.quote(query)
    ranked_source_ids = base
      .select("content_sources.id, ts_rank(content_sources.search_vector, websearch_to_tsquery('english', #{quoted_query})) AS rank")
      .order("rank DESC")
      .limit(limit)
      .map(&:id)

    return [] if ranked_source_ids.empty?

    # Step 2: Load best chunk per source
    if query_embedding
      chunks = where(content_source_id: ranked_source_ids)
        .nearest_neighbors(:embedding, query_embedding, distance: "cosine")
        .includes(content_source: [:organization, { publication: :organization }])
        .limit(limit * 3)
        .to_a

      chunks = filter_published_blog_posts(chunks)
      dedup_by_source(chunks).first(limit)
    else
      # No embedding — use first chunk per source, ordered by ts_rank
      chunks = where(content_source_id: ranked_source_ids, chunk_position: 0)
        .includes(content_source: [:organization, { publication: :organization }])
        .to_a

      chunks = filter_published_blog_posts(chunks)

      # Maintain ts_rank ordering
      source_rank = ranked_source_ids.each_with_index.to_h
      chunks.sort_by { |c| source_rank[c.content_source_id] || Float::INFINITY }
        .first(limit)
    end
  end

  # Apply additive interest boost to RRF scores based on cosine similarity
  # between chunk embeddings and user's interest embeddings.
  def self.apply_interest_boost(rrf_scores, user)
    interest_embeddings = cached_interest_embeddings(user)
    return if interest_embeddings.blank?

    rrf_scores.each do |chunk, score|
      next unless chunk.embedding.present?

      max_sim = interest_embeddings.map { |ie| cosine_similarity(chunk.embedding, ie) }.max || 0
      rrf_scores[chunk] = score + INTEREST_BOOST * max_sim
    end
  end

  # Cache user interest embeddings in Rails.cache (1hr TTL).
  # Invalidated by UserChannelPreference after_commit callback.
  def self.cached_interest_embeddings(user)
    cache_key = "user_interest_embeddings:#{user.id}"

    Rails.cache.fetch(cache_key, expires_in: 1.hour) do
      interests = ContentRelevanceService.derive_user_interests(user)
      next [] if interests.empty?

      EmbeddingService.embed_batch(interests) || []
    end
  end

  # Cosine similarity between two embedding vectors.
  # Returns value in [-1, 1] range (1 = identical, 0 = orthogonal, -1 = opposite).
  def self.cosine_similarity(a, b)
    return 0.0 if a.nil? || b.nil? || a.length != b.length

    dot = 0.0
    norm_a = 0.0
    norm_b = 0.0

    a.length.times do |i|
      dot += a[i] * b[i]
      norm_a += a[i] * a[i]
      norm_b += b[i] * b[i]
    end

    denominator = Math.sqrt(norm_a) * Math.sqrt(norm_b)
    denominator.zero? ? 0.0 : dot / denominator
  end
end
