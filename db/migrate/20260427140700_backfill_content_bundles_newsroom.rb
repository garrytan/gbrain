class BackfillContentBundlesNewsroom < ActiveRecord::Migration[8.0]
  # Batched backfill of content_bundles.newsroom_id.
  # The column already exists from a prior unused migration; this one
  # populates it.
  #
  # Strategy:
  #   1. Bundles with a root_content_source: derive newsroom_id from the root.
  #      After Schema A backfill, every ContentSource has a newsroom_id, so
  #      this works for the entire bundle population.
  #   2. voice_extraction bundles: have NO root_content_source by design
  #      (the model has `validates :root_content_source, presence: true,
  #      unless: :voice_extraction?`). Assign explicitly to GL.
  #
  # Consistency invariant: after this migration, for every bundle with a
  # root, bundle.newsroom_id == root.newsroom_id. Verified at the end.
  disable_ddl_transaction!

  def up
    gl = Newsroom.find_by!(slug: "garrys-list")

    # Step 1: bundles with a root_content_source — derive from the root.
    # Use a single SQL UPDATE-FROM to avoid loading rows; chunk by id range
    # so the lock window stays small even on the RAG-corpus-sized table.
    min_id = ContentBundle.unscoped.minimum(:id)
    max_id = ContentBundle.unscoped.maximum(:id)
    return unless min_id && max_id

    chunk_size = 1000
    (min_id..max_id).step(chunk_size) do |chunk_start|
      chunk_end = chunk_start + chunk_size - 1
      execute(<<~SQL)
        UPDATE content_bundles cb
        SET newsroom_id = cs.newsroom_id
        FROM content_sources cs
        WHERE cb.root_content_source_id = cs.id
          AND cb.newsroom_id IS NULL
          AND cb.id BETWEEN #{chunk_start} AND #{chunk_end}
      SQL
    end

    # Step 2: voice_extraction bundles (rootless) — assign to GL.
    ContentBundle.unscoped
      .where(newsroom_id: nil, bundle_type: "voice_extraction")
      .in_batches(of: 1000) { |batch| batch.update_all(newsroom_id: gl.id) }

    # Step 3: late-derive from root for any bundle inserted past the original
    # max_id. Workers are drained for the deploy but cron writers can still
    # create bundles in the gap. Use the same UPDATE-FROM as step 1 so newly
    # inserted bundles get their newsroom_id from their root (correct for a
    # multi-newsroom future), not blanket-defaulted to GL.
    execute(<<~SQL)
      UPDATE content_bundles cb
      SET newsroom_id = cs.newsroom_id
      FROM content_sources cs
      WHERE cb.root_content_source_id = cs.id
        AND cb.newsroom_id IS NULL
        AND cb.id > #{max_id}
    SQL

    # Step 4: orphan-root rescue. Anything still NULL is either a true orphan
    # (root_content_source_id points to a deleted CS — INNER JOIN dropped it)
    # or a non-voice_extraction bundle with NULL root (shouldn't happen per
    # validation, but defense-in-depth). Default to GL with a log line so
    # post-deploy audits can find these. Bounded loop prevents pathological
    # concurrent-insert spin even though prod's hazard is near-zero.
    max_iterations = 200
    iterations = 0
    loop do
      iterations += 1
      affected = ContentBundle.unscoped
        .where(newsroom_id: nil)
        .limit(1000)
        .update_all(newsroom_id: gl.id)
      break if affected == 0
      Rails.logger.info("[BackfillContentBundles] orphan rescue: #{affected} rows -> GL (iteration #{iterations})")
      raise "BackfillContentBundles mop-up exceeded #{max_iterations} iterations (#{iterations * 1000}+ rows). Investigate before retrying." if iterations >= max_iterations
    end

    # Verify completeness.
    null_count = ContentBundle.unscoped.where(newsroom_id: nil).count
    if null_count > 0
      raise "Backfill incomplete: #{null_count} content_bundles still have NULL newsroom_id"
    end

    # Verify consistency: bundle.newsroom_id == root.newsroom_id where root exists.
    inconsistent = ContentBundle.unscoped
      .joins("JOIN content_sources ON content_sources.id = content_bundles.root_content_source_id")
      .where("content_sources.newsroom_id != content_bundles.newsroom_id")
      .count
    if inconsistent > 0
      raise "Consistency check failed: #{inconsistent} bundles disagree with root.newsroom_id"
    end
  end

  def down
    # Backfill is a one-way data fix. The column itself stays. No-op.
  end
end
