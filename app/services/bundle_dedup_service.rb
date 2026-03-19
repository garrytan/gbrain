# Detects and resolves duplicate content bundles.
#
# Two detection paths (both zero-LLM-cost):
#   1. Source overlap: Bundles sharing ContentSource IDs (DB query)
#   2. Embedding similarity: Cosine distance via pgvector (if embeddings exist)
#
# Decision tree:
#
#   check!
#     │
#     ├─ Already merged? → :skip
#     ├─ Voice extraction? → :skip
#     │
#     ├─ Find candidates via source overlap (DB query, free, same author only)
#     ├─ Find candidates via embedding cosine similarity (same author only)
#     ├─ Compute common sources (sources in 3+ author bundles → excluded)
#     ├─ Score & rank (composite: 70% source overlap + 30% cosine)
#     │   ├─ Source overlap requires min_shared_sources (default 2)
#     │   ├─ Common sources excluded from overlap calculation
#     │   └─ Cosine-only matches independent of source overlap
#     │
#     ├─ No candidate above threshold? → :no_match
#     │
#     └─ Best candidate found
#          ├─ Target already merged (race)? → :no_match
#          ├─ Target post NOT bookmarked → auto-merge + audit log → :merged
#          └─ Target post IS bookmarked → flag + audit log → :flagged
#
# Used by: ProcessJob step 3.5 (after completeness, before worthiness)
#
class BundleDedupService
  include IngestLoggable

  Result = Data.define(:action, :target_bundle, :reason) do
    def merged?   = action == :merged
    def flagged?  = action == :flagged
    def no_match? = action == :no_match
    def skip?     = action == :skip
  end

  def initialize(bundle, xpost: nil, job_id: nil, time_range_override: nil)
    @bundle = bundle
    @xpost = xpost
    @job_id = job_id
    @time_range = time_range_override || config[:time_range_hours].hours
    @current_step = :dedup
  end

  # Main entry point. Returns a Result.
  def check!
    return Result.new(action: :skip, target_bundle: nil,
                      reason: "Already merged into ContentBundle##{@bundle.merged_into_id}") if @bundle.merged?

    return Result.new(action: :skip, target_bundle: nil,
                      reason: "Voice extraction bundle") if @bundle.voice_extraction?

    # Step 1: Find candidates via source overlap (free, fast)
    candidates = find_by_source_overlap
    ilog "Dedup: #{candidates.size} candidate(s) from source overlap"

    # Step 2: Find candidates via embedding similarity (if we have embeddings)
    if @bundle.embedding.present?
      semantic_candidates = find_by_embedding_similarity
      ilog "Dedup: #{semantic_candidates.size} candidate(s) from embedding similarity"

      seen = Set.new(candidates.map(&:id))
      semantic_candidates.each do |c|
        candidates << c unless seen.include?(c.id)
      end
    else
      ilog "Dedup: no embedding available, using source overlap only"
    end

    return Result.new(action: :no_match, target_bundle: nil,
                      reason: "No duplicates found") if candidates.empty?

    # Step 2.5: Compute common sources (called once, not per-candidate)
    new_source_ids = Set.new(@bundle.content_bundle_items.pluck(:content_source_id))
    common_ids = exclude_common_sources(new_source_ids)
    ilog "Dedup: #{common_ids.size} common source(s) excluded" if common_ids.any?

    # Step 3: Score and rank
    best = score_candidates(candidates, common_ids: common_ids)
    return Result.new(action: :no_match, target_bundle: nil,
                      reason: "No candidates above threshold") unless best

    target_bundle = best[:bundle]
    reason = best[:reason]
    @last_score = best[:score]
    @last_overlap_ratio = best[:overlap_ratio]
    @last_cosine_distance = best[:cosine_distance]
    @last_common_source_ids = best[:common_source_ids]
    ilog "Dedup: best match = ContentBundle##{target_bundle.id} (#{reason})"

    # Step 4: Check bookmark status of target's post
    target_post = target_bundle.post
    if target_post && PostNote.where(post_id: target_post.id).unresolved.exists?
      flag_as_merge_candidate!(target_bundle, reason, best[:score])
      Result.new(action: :flagged, target_bundle: target_bundle,
                 reason: "Target Post##{target_post.id} is bookmarked. #{reason}")
    else
      if merge_into!(target_bundle, reason)
        Result.new(action: :merged, target_bundle: target_bundle, reason: reason)
      else
        Result.new(action: :no_match, target_bundle: nil, reason: "Target was merged by another process")
      end
    end
  end

  private

  # ═══════════════════════════════════════════════════════════════
  # DETECTION: Source Overlap
  # ═══════════════════════════════════════════════════════════════

  def find_by_source_overlap
    source_ids = @bundle.content_bundle_items.pluck(:content_source_id)
    return [] if source_ids.empty?

    scope = ContentBundle
      .not_merged
      .joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: source_ids })
      .where.not(id: @bundle.id)
      .where("content_bundles.created_at > ?", @time_range.ago)

    # Scope to same author — don't merge across different X accounts
    scope = scope_by_pipeline_owner(scope)

    scope
      .distinct
      .includes(:content_bundle_items, :post)
      .limit(10)
      .to_a
  end

  # ═══════════════════════════════════════════════════════════════
  # DETECTION: Embedding Similarity
  # ═══════════════════════════════════════════════════════════════

  def find_by_embedding_similarity
    return [] unless @bundle.embedding.present?

    # nearest_neighbors doesn't compose well with joins, so filter by author after
    results = ContentBundle
      .not_merged
      .with_embedding
      .where.not(id: @bundle.id)
      .where("content_bundles.created_at > ?", @time_range.ago)
      .nearest_neighbors(:embedding, @bundle.embedding, distance: "cosine")
      .limit(10)
      .to_a
      .select { |b| b.neighbor_distance <= config[:cosine_distance_threshold] }

    # Filter to same author (post author preferred, x_account fallback)
    if post_author_id
      author_bundle_ids = Post.where(author_id: post_author_id, content_bundle_id: results.map(&:id))
        .pluck(:content_bundle_id).to_set
      results.select { |b| author_bundle_ids.include?(b.id) }
    elsif pipeline_x_account_id
      owner_bundle_ids = XPost.where(x_account_id: pipeline_x_account_id, content_bundle_id: results.map(&:id))
        .pluck(:content_bundle_id).to_set
      results.select { |b| owner_bundle_ids.include?(b.id) }
    else
      results
    end
  end

  # ═══════════════════════════════════════════════════════════════
  # SCORING
  # ═══════════════════════════════════════════════════════════════

  # Overlap ratio formula (asymmetric):
  #   shared_source_count / new_bundle_source_count
  #
  # "What fraction of the NEW bundle's content is already covered?"
  def score_candidates(candidates, common_ids: Set.new)
    new_source_ids = Set.new(@bundle.content_bundle_items.pluck(:content_source_id))
    return nil if new_source_ids.empty?

    scored = candidates.filter_map do |candidate|
      candidate_source_ids = Set.new(candidate.content_bundle_items.map(&:content_source_id))
      shared = new_source_ids & candidate_source_ids
      overlap_ratio = shared.size.to_f / new_source_ids.size

      parts = []
      parts << "Source overlap: #{shared.size}/#{new_source_ids.size} (#{(overlap_ratio * 100).round}%)" if shared.any?

      # Apply commonality weighting: exclude "common reference" sources
      if common_ids.any? && shared.any?
        effective_shared = shared - common_ids
        effective_new = new_source_ids - common_ids
        overlap_ratio = effective_new.any? ? effective_shared.size.to_f / effective_new.size : 0.0
        parts << "Common sources excluded: #{(shared & common_ids).size}" if (shared & common_ids).any?
      end

      cosine_distance = candidate.respond_to?(:neighbor_distance) ? candidate.neighbor_distance : nil
      parts << "Cosine distance: #{cosine_distance.round(3)}" if cosine_distance

      min_shared = config[:min_shared_sources] || 2
      meets_overlap = overlap_ratio >= config[:source_overlap_threshold] &&
                      shared.size >= min_shared
      meets_cosine = cosine_distance.present? && cosine_distance <= config[:cosine_distance_threshold]

      next unless meets_overlap || meets_cosine

      # Composite score: prefer source overlap (deterministic) over cosine
      score = 0.0
      score += overlap_ratio * 0.7 if meets_overlap
      score += (1.0 - cosine_distance) * 0.3 if meets_cosine

      { bundle: candidate, score: score, reason: parts.join(". "),
        overlap_ratio: overlap_ratio, cosine_distance: cosine_distance,
        common_source_ids: (shared & common_ids).to_a }
    end

    scored.max_by { |s| s[:score] }
  end

  # ═══════════════════════════════════════════════════════════════
  # ACTION: Auto-Merge
  # ═══════════════════════════════════════════════════════════════

  def merge_into!(target_bundle, reason)
    copied_ids = nil
    ActiveRecord::Base.transaction do
      # Lock in ID order — globally consistent ordering prevents deadlocks
      first, second = [@bundle, target_bundle].sort_by(&:id)
      first.lock!
      second.lock!

      if target_bundle.merged?
        ilog "Dedup: target ContentBundle##{target_bundle.id} was merged by another process, skipping"
        return false
      end
      if @bundle.merged?
        ilog "Dedup: source ContentBundle##{@bundle.id} was merged by another process, skipping"
        return false
      end

      ilog "Dedup: merging ContentBundle##{@bundle.id} into ContentBundle##{target_bundle.id}"

      copied_ids = target_bundle.copy_items_from!(@bundle)
      ilog "Dedup: copied #{copied_ids.size} unique item(s) to target bundle"

      @bundle.update!(
        merged_into: target_bundle,
        merged_at: Time.current
      )
    end

    # After transaction: rebuild metadata and queue async regen
    ContentBundleBuilder.rebuild_metadata(target_bundle)
    target_bundle.update!(formatted_context: nil, context_generated_at: nil)

    if target_bundle.post.present?
      PostReingestJob.perform_later(target_bundle.post.id)
      ilog "Dedup: queued PostReingestJob for Post##{target_bundle.post.id}"
    end

    # Archive the loser's post — it's now redundant
    if @bundle.post.present? && @bundle.post.draft?
      @bundle.post.update!(status: "archived")
      ilog "Dedup: archived loser Post##{@bundle.post.id}"
    end

    # Audit log (non-fatal — merge already succeeded)
    write_audit_log!(target_bundle, "merged", reason, copied_ids)

    ilog "Dedup: merge complete. #{reason}"
    true
  end

  # ═══════════════════════════════════════════════════════════════
  # ACTION: Flag for Manual Review
  # ═══════════════════════════════════════════════════════════════

  def flag_as_merge_candidate!(target_bundle, reason, score)
    # Always set the lightweight column (survives even if group creation fails)
    @bundle.update!(
      merge_candidate_bundle_id: target_bundle.id,
      merge_candidate_at: Time.current,
      merge_candidate_reason: "Target Post##{target_bundle.post&.id} is bookmarked. #{reason}"
    )

    # Create/update BundleMergeGroup for admin UI (non-fatal on failure)
    if target_bundle.post.present?
      group = BundleMergeGroup.find_or_create_by!(anchor_post: target_bundle.post) do |g|
        g.similarity_score = score
      end
      # Re-open dismissed/merged groups so new candidates are visible in the review queue
      group.update!(status: :pending) unless group.pending?
      group.bundle_merge_candidates.find_or_create_by!(content_bundle: @bundle) do |c|
        c.similarity_score = score
      end
    end

    # Audit log (non-fatal)
    write_audit_log!(target_bundle, "flagged", reason)

    ilog "Dedup: flagged as merge candidate (target post is bookmarked)"
  rescue => e
    # Non-fatal: group creation failed but lightweight column is already set.
    # Pipeline continues normally — new bundle gets its own post.
    ilog "Dedup: BundleMergeGroup creation failed (non-fatal): #{e.class}: #{e.message}", level: :warn
    Sentry.capture_exception(e, extra: {
      bundle_id: @bundle.id,
      target_bundle_id: target_bundle.id
    })
  end

  # ═══════════════════════════════════════════════════════════════
  # SOURCE COMMONALITY WEIGHTING
  # ═══════════════════════════════════════════════════════════════

  # Sources appearing in 3+ author bundles are "common references" (e.g., a
  # government budget doc cited repeatedly). These are excluded from overlap
  # scoring to prevent false positives from prolific single-topic authors.
  def exclude_common_sources(source_ids)
    return Set.new if source_ids.empty?

    common_threshold = config[:common_source_threshold] || 3
    author_bundle_scope = ContentBundle.not_merged
      .where("content_bundles.created_at > ?", @time_range.ago)
      .where.not(id: @bundle.id)
    author_bundle_scope = scope_by_pipeline_owner(author_bundle_scope)

    source_counts = ContentBundleItem
      .where(content_bundle: author_bundle_scope)
      .where(content_source_id: source_ids.to_a)
      .reorder(nil)
      .group(:content_source_id)
      .count

    source_counts.select { |_, count| count >= common_threshold }.keys.to_set
  rescue ActiveRecord::StatementTimeout, ActiveRecord::QueryCanceled => e
    ilog "Dedup: commonality query timed out, skipping weighting: #{e.message}", level: :warn
    Set.new
  end

  # ═══════════════════════════════════════════════════════════════
  # AUDIT LOG
  # ═══════════════════════════════════════════════════════════════

  def write_audit_log!(target_bundle, action, reason, copied_ids = nil)
    DedupMergeLog.create!(
      source_bundle: @bundle,
      target_bundle: target_bundle,
      action: action,
      similarity_score: @last_score,
      overlap_ratio: @last_overlap_ratio,
      cosine_distance: @last_cosine_distance,
      reason: reason,
      copied_source_ids: copied_ids,
      common_source_ids: @last_common_source_ids
    )
  rescue => e
    ilog "Dedup: audit log write failed (non-fatal): #{e.class}: #{e.message}", level: :warn
    Sentry.capture_exception(e, extra: { bundle_id: @bundle.id, target_bundle_id: target_bundle.id })
  end

  # Scope to same author — don't merge across different authors.
  # In a newsroom, different writers covering the same story is intentional, not a dupe.
  #
  # Uses Post.author_id when available (rake task, late-pipeline).
  # Falls back to XPost.x_account_id (live pipeline at step 3.5, before post exists).
  # If neither is available, returns unscoped (single-author setups).
  def scope_by_pipeline_owner(scope)
    if post_author_id
      scope.joins(:post).where(posts: { author_id: post_author_id })
    elsif pipeline_x_account_id
      scope.joins("INNER JOIN x_posts ON x_posts.content_bundle_id = content_bundles.id")
           .where(x_posts: { x_account_id: pipeline_x_account_id })
    else
      scope
    end
  end

  def post_author_id
    @post_author_id ||= @bundle.post&.author_id ||
      Post.where(content_bundle_id: @bundle.id).pick(:author_id)
  end

  def pipeline_x_account_id
    @pipeline_x_account_id ||= @xpost&.x_account_id ||
      XPost.where(content_bundle_id: @bundle.id).pick(:x_account_id)
  end

  def config
    @config ||= AppConstants.bundle_dedup
  end
end
