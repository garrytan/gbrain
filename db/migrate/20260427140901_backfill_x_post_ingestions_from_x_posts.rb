class BackfillXPostIngestionsFromXPosts < ActiveRecord::Migration[8.0]
  # Schema D backfill: for every existing XPost with pipeline state set,
  # create one XPostIngestion row scoped to GL with the same state copied.
  #
  # After this migration, the legacy XPost columns (content_bundle_id,
  # content_source_id, post_id, processing_step, processing_error,
  # processing_attempted_at, bundle_created_at, post_generated_at,
  # can_retry, degraded_reason, degraded_details) remain populated for
  # back-compat with admin views. ProcessJob refactor (Code C) will switch
  # the pipeline writes to XPostIngestion.
  disable_ddl_transaction!

  def up
    gl = Newsroom.find_by!(slug: "garrys-list")

    # Use SQL UPDATE-INSERT-FROM for speed and atomicity per chunk.
    min_id = execute("SELECT MIN(id) FROM x_posts WHERE content_bundle_id IS NOT NULL OR content_source_id IS NOT NULL OR post_id IS NOT NULL OR processing_step IS NOT NULL").first["min"]&.to_i
    max_id = execute("SELECT MAX(id) FROM x_posts WHERE content_bundle_id IS NOT NULL OR content_source_id IS NOT NULL OR post_id IS NOT NULL OR processing_step IS NOT NULL").first["max"]&.to_i
    return unless min_id && max_id

    chunk_size = 1000
    (min_id..max_id).step(chunk_size) do |chunk_start|
      chunk_end = chunk_start + chunk_size - 1
      execute(<<~SQL)
        INSERT INTO x_post_ingestions (
          x_post_id, newsroom_id,
          content_source_id, content_bundle_id, post_id,
          processing_step, processing_error, processing_attempted_at,
          bundle_created_at, post_generated_at,
          can_retry, degraded_reason, degraded_details,
          created_at, updated_at
        )
        SELECT
          xp.id, #{gl.id},
          xp.content_source_id, xp.content_bundle_id, xp.post_id,
          xp.processing_step, xp.processing_error, xp.processing_attempted_at,
          xp.bundle_created_at, xp.post_generated_at,
          COALESCE(xp.can_retry, TRUE), xp.degraded_reason, xp.degraded_details,
          NOW(), NOW()
        FROM x_posts xp
        WHERE xp.id BETWEEN #{chunk_start} AND #{chunk_end}
          AND (
            xp.content_bundle_id IS NOT NULL
            OR xp.content_source_id IS NOT NULL
            OR xp.post_id IS NOT NULL
            OR xp.processing_step IS NOT NULL
          )
        ON CONFLICT (x_post_id, newsroom_id) DO NOTHING
      SQL
    end

    # Final mop-up for rows inserted past max_id during the migration window.
    # ProcessJob workers are drained for the deploy, but recurring schedulers
    # (Solid Queue recurring tasks, cron) could still create x_posts in the
    # gap between max_id sampling and migration completion. Without this, any
    # such row is missed, the count parity check below raises, and the
    # 15-migration chain aborts. ON CONFLICT keeps it idempotent.
    execute(<<~SQL)
      INSERT INTO x_post_ingestions (
        x_post_id, newsroom_id,
        content_source_id, content_bundle_id, post_id,
        processing_step, processing_error, processing_attempted_at,
        bundle_created_at, post_generated_at,
        can_retry, degraded_reason, degraded_details,
        created_at, updated_at
      )
      SELECT
        xp.id, #{gl.id},
        xp.content_source_id, xp.content_bundle_id, xp.post_id,
        xp.processing_step, xp.processing_error, xp.processing_attempted_at,
        xp.bundle_created_at, xp.post_generated_at,
        COALESCE(xp.can_retry, TRUE), xp.degraded_reason, xp.degraded_details,
        NOW(), NOW()
      FROM x_posts xp
      WHERE xp.id > #{max_id}
        AND (
          xp.content_bundle_id IS NOT NULL
          OR xp.content_source_id IS NOT NULL
          OR xp.post_id IS NOT NULL
          OR xp.processing_step IS NOT NULL
        )
      ON CONFLICT (x_post_id, newsroom_id) DO NOTHING
    SQL

    # Verify count parity: every XPost with pipeline state has a GL ingestion row.
    expected = execute(<<~SQL).first["count"].to_i
      SELECT COUNT(*) FROM x_posts
      WHERE content_bundle_id IS NOT NULL
        OR content_source_id IS NOT NULL
        OR post_id IS NOT NULL
        OR processing_step IS NOT NULL
    SQL
    actual = execute("SELECT COUNT(*) FROM x_post_ingestions WHERE newsroom_id = #{gl.id}").first["count"].to_i

    if actual < expected
      raise "XPostIngestion backfill incomplete: expected #{expected} GL ingestion rows, got #{actual}"
    end
  end

  def down
    # Backfill is one-way. Dropping the table (the previous migration's down)
    # removes the data. No-op here.
  end
end
