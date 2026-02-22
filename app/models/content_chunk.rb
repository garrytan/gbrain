class ContentChunk < ApplicationRecord
  belongs_to :content_source
  belongs_to :content_media, optional: true
  has_neighbors :embedding

  validates :chunk_text, presence: true

  scope :embedded, -> { where.not(embedding: nil) }
  scope :ordered, -> { order(:chunk_position) }

  INTEREST_BOOST = 0.003

  # Split text into overlapping chunks for RAG embedding.
  # Shared by ContentIngestionService, ContentMediaIndexer, and BlogPostRagService.
  def self.chunk_text(text)
    words = text.split
    chunks = []
    start_idx = 0
    while start_idx < words.length
      end_idx = [start_idx + AppConstants.chunk_size, words.length].min
      chunks << words[start_idx...end_idx].join(" ")
      start_idx += (AppConstants.chunk_size - AppConstants.chunk_overlap)
    end
    chunks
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
  def self.search(query = nil, embedding: nil, limit: 5, weight_by_affinity: false, source_scope: nil, exclude_source_ids: nil)
    query_embedding = embedding || EmbeddingService.embed(query)
    return none if query_embedding.nil?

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
                         exclude_source_ids: nil, user: nil)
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

    rrf_scores
      .sort_by { |_, score| -score }
      .first(limit)
      .map(&:first)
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

  def to_s
    chunk_text.truncate(100)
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
