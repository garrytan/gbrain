# Discovers relevant content across multiple interests using graph-enhanced
# retrieval with Reciprocal Rank Fusion (RRF) for result merging.
#
#   ContentRelevanceService.search(interests:, source_scope:)
#
#   ┌─────────────────────────────────────────────────────┐
#   │ 1. Batch embed interests (1 API call)               │
#   └──────────────────────┬──────────────────────────────┘
#                          │
#          ┌───────────────┼───────────────┐
#          │  For each interest + embedding │
#          │               │               │
#    ┌─────▼─────┐   ┌────▼────┐   ┌──────▼──────┐
#    │ Primary   │   │ Channel │   │ Bundle      │
#    │ vector    │   │ expand  │   │ expand      │
#    │ search    │   │ search  │   │ search      │
#    │ (global/  │   │ (same   │   │ (sibling    │
#    │  scoped)  │   │ channel)│   │  content)   │
#    └─────┬─────┘   └────┬────┘   └──────┬──────┘
#          │              │               │
#          └──────────────┼───────────────┘
#                         │
#              ┌──────────▼──────────┐
#              │ RRF merge all lists │
#              │ score = Σ 1/(60+rank)│
#              └──────────┬──────────┘
#                         │
#              ┌──────────▼──────────┐
#              │ Preload associations│
#              │ (content_sources)   │
#              └──────────┬──────────┘
#                         │
#              ┌──────────▼──────────┐
#              │ Signal boosts       │
#              │ +affinity, +recency │
#              └──────────┬──────────┘
#                         │
#              ┌──────────▼──────────┐
#              │ Return top-N chunks │
#              └─────────────────────┘
#
class ContentRelevanceService
  RRF_K = 60 # RRF constant — higher = less weight to top ranks
  AFFINITY_BOOST = 0.002
  RECENCY_BOOST = 0.001
  PER_INTEREST_LIMIT = 20

  def self.search(interests:, limit: 10, source_scope: nil, newsroom: nil)
    new(source_scope: source_scope, newsroom: newsroom).search(interests, limit: limit)
  end

  # Derive interests from user's profile, channel preferences, and memories.
  # Returns empty array if user has no signal data.
  def self.for_user(user, limit: 10, source_scope: nil, newsroom: nil)
    interests = derive_user_interests(user)
    return [] if interests.empty?

    search(interests: interests, limit: limit, source_scope: source_scope, newsroom: newsroom)
  end

  # newsroom: scopes the channel-expansion lookup AND the chunk searches by
  # newsroom. The digest pipeline passes Newsroom.default explicitly; the rake
  # task passes whatever the operator wants. nil = global (back-compat).
  def initialize(source_scope: nil, newsroom: nil)
    @source_scope = source_scope
    @newsroom = newsroom
  end

  def search(interests, limit: 10)
    return [] if interests.blank?

    # 1. Batch embed all interests (1 API call)
    embeddings = EmbeddingService.embed_batch(interests)
    return [] if embeddings.nil? || embeddings.empty?

    # Pair interests with their embeddings, skip any that failed
    paired = interests.zip(embeddings).reject { |_, emb| emb.nil? }
    return [] if paired.empty?

    # 2. For each interest, collect ranked lists from multiple sources
    all_ranked_lists = []
    seed_source_ids = Set.new

    paired.each do |interest, emb|
      # Primary vector search (global or scoped). Newsroom kwarg is forwarded
      # only when the caller asked for newsroom isolation — otherwise the
      # search stays global to preserve existing rake-task behavior.
      primary_results = chunk_search(embedding: emb, source_scope: @source_scope)
      if primary_results.any?
        all_ranked_lists << primary_results.to_a
        primary_results.each { |c| seed_source_ids << c.content_source_id }
      end

      # Channel expansion — find content in the same topic channel.
      # find_for_issue is newsroom-scoped so RA digest interests don't match
      # GL channels (and vice versa).
      channel = Channel.find_for_issue(interest, embedding: emb, newsroom: @newsroom)
      if channel
        channel_scope = channel_content_scope(channel)
        # Intersect with source_scope if provided
        channel_scope = channel_scope.where(id: @source_scope.select(:id)) if @source_scope
        channel_results = chunk_search(embedding: emb, source_scope: channel_scope)
        if channel_results.any?
          all_ranked_lists << channel_results.to_a
          channel_results.each { |c| seed_source_ids << c.content_source_id }
        end
      end
    end

    # 3. Bundle expansion — find sibling content via ContentBundleItem
    if seed_source_ids.any?
      bundle_scope = bundle_expansion_scope(seed_source_ids)
      # Intersect with source_scope if provided
      bundle_scope = bundle_scope.where(id: @source_scope.select(:id)) if @source_scope

      paired.each do |_, emb|
        bundle_results = chunk_search(embedding: emb, source_scope: bundle_scope)
        all_ranked_lists << bundle_results.to_a if bundle_results.any?
      end
    end

    return [] if all_ranked_lists.empty?

    # 4. RRF merge all ranked lists
    rrf_scores = rrf_merge(all_ranked_lists)

    # 4.5 Preload content_sources for signal boost (avoids N+1)
    ActiveRecord::Associations::Preloader.new(
      records: rrf_scores.keys,
      associations: :content_source
    ).call

    # 5. Signal boosts (tie-breakers, won't overwhelm RRF)
    apply_signal_boosts(rrf_scores)

    # 6. Return top-N chunks sorted by score descending
    rrf_scores
      .sort_by { |_, score| -score }
      .first(limit)
      .map(&:first)
  end

  # RRF merge: score(chunk) = Σ 1/(K + rank_in_list_i)
  # Chunks appearing in multiple lists get higher scores.
  # Exposed as class method for isolated unit testing.
  def self.rrf_merge(ranked_lists, k: RRF_K)
    scores = Hash.new(0.0)

    ranked_lists.each do |list|
      list.each_with_index do |chunk, rank|
        scores[chunk] += 1.0 / (k + rank)
      end
    end

    scores
  end

  private

  # Centralized chunk-search helper. Forwards `newsroom:` only when set so
  # legacy callers (rake task with no newsroom) keep their global behavior.
  # scope_to_newsroom raises on nil, so guard the kwarg here.
  def chunk_search(embedding:, source_scope:)
    if @newsroom
      ContentChunk.search(embedding: embedding, limit: PER_INTEREST_LIMIT, source_scope: source_scope, newsroom: @newsroom)
    else
      ContentChunk.search(embedding: embedding, limit: PER_INTEREST_LIMIT, source_scope: source_scope)
    end
  end

  def rrf_merge(ranked_lists)
    self.class.rrf_merge(ranked_lists)
  end

  def apply_signal_boosts(scores)
    scores.each do |chunk, score|
      source = chunk.content_source

      # Affinity boost: normalized to [0, 1] range, scaled by AFFINITY_BOOST
      affinity = source.affinity_score || source.inherited_affinity_score || 0
      scores[chunk] = score + AFFINITY_BOOST * ((affinity + 100) / 200.0)

      # Recency boost: half-life of 30 days
      if source.published_at
        days_old = [(Time.current - source.published_at) / 1.day, 0].max
        scores[chunk] = scores[chunk] + RECENCY_BOOST * (0.5**(days_old / 30.0))
      end
    end
  end

  # Build a ContentSource scope for all content classified into a channel.
  #
  #   Channel → XPost (via channel_id FK) → ContentSource
  #   Channel → PostClassification → Post → ContentSource (via metadata post_id)
  #
  def channel_content_scope(channel)
    # XPost path: tweets classified into this channel
    xpost_source_ids = XPost.where(channel_id: channel.id)
      .where.not(content_source_id: nil)
      .select(:content_source_id)

    # Blog post path: posts classified into this channel
    post_ids = PostClassification.where(channel_id: channel.id).pluck(:post_id)
    if post_ids.any?
      blog_source_ids = ContentSource.where(source_type: "blog_post")
        .where("metadata->>'post_id' IN (?)", post_ids.map(&:to_s))
        .select(:id)
      ContentSource.where(id: xpost_source_ids).or(ContentSource.where(id: blog_source_ids))
    else
      ContentSource.where(id: xpost_source_ids)
    end
  end

  # Find sibling content via ContentBundleItem membership.
  # Given seed source IDs, find what bundles they belong to, then
  # find other sources in those bundles (excluding seeds).
  def bundle_expansion_scope(seed_source_ids)
    bundle_ids = ContentBundleItem
      .where(content_source_id: seed_source_ids.to_a)
      .pluck(:content_bundle_id)
      .uniq

    return ContentSource.none if bundle_ids.empty?

    expanded_source_ids = ContentBundleItem
      .where(content_bundle_id: bundle_ids)
      .where.not(content_source_id: seed_source_ids.to_a)
      .pluck(:content_source_id)
      .uniq

    ContentSource.where(id: expanded_source_ids)
  end

  # Derive 3-8 interest strings from user's profile data.
  #
  #   UserChannelPreference (support) → channel display names
  #   UserPoliticalProfile.issue_positions → "issue stance" strings
  #   UserMemory (active, high_confidence, issue/politician) → content
  #
  def self.derive_user_interests(user)
    interests = []

    # Channel preferences where user supports the channel
    supported_channels = user.channel_preferences
      .support
      .includes(:channel)
      .limit(5)

    supported_channels.each do |pref|
      interests << pref.channel.display_name if pref.channel
    end

    # Issue positions from political profile
    profile = user.political_profile
    if profile&.issue_positions.present?
      profile.issue_positions
        .select { |p| p["stance"] == "support" }
        .first(3)
        .each { |p| interests << "#{p['issue']} #{p['stance']}" }
    end

    # High-confidence memories about issues and politicians
    user.memories
      .active
      .high_confidence
      .where(category: %w[issue politician])
      .limit(5)
      .each { |m| interests << m.content }

    interests.uniq.first(8)
  end
end
