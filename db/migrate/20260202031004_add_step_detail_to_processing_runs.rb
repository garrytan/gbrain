class AddStepDetailToProcessingRuns < ActiveRecord::Migration[8.1]
  def up
    # Real-time progress tracking for agentic tool calls
    add_column :processing_runs, :current_step_detail, :jsonb, default: {}

    # Phase timing for research (Phase 1) and generation (Phase 2)
    add_column :processing_runs, :phase_1_started_at, :datetime
    add_column :processing_runs, :phase_1_completed_at, :datetime
    add_column :processing_runs, :phase_2_started_at, :datetime
    add_column :processing_runs, :phase_2_completed_at, :datetime

    # Full prompt/response storage for debugging
    add_column :processing_runs, :research_prompt, :text
    add_column :processing_runs, :research_response, :text
    add_column :processing_runs, :generation_prompt, :text
    add_column :processing_runs, :generation_response, :text

    # Efficient lookup of runs by post (descending for "most recent")
    add_index :processing_runs, [:post_id, :created_at], order: { created_at: :desc },
              name: "index_processing_runs_on_post_id_created_at_desc"

    # Backfill ProcessingRuns from existing Post data
    backfill_from_posts
  end

  def down
    remove_index :processing_runs, name: "index_processing_runs_on_post_id_created_at_desc"
    remove_column :processing_runs, :generation_response
    remove_column :processing_runs, :generation_prompt
    remove_column :processing_runs, :research_response
    remove_column :processing_runs, :research_prompt
    remove_column :processing_runs, :phase_2_completed_at
    remove_column :processing_runs, :phase_2_started_at
    remove_column :processing_runs, :phase_1_completed_at
    remove_column :processing_runs, :phase_1_started_at
    remove_column :processing_runs, :current_step_detail

    # Remove backfilled records
    execute "DELETE FROM processing_runs WHERE job_type = 'BackfillMigration'"
  end

  private

  def backfill_from_posts
    # Find posts with generation data but no ProcessingRun
    # Uses raw SQL since Post model may change
    posts_sql = <<~SQL
      SELECT p.id, p.generation_prompt, p.generation_response, p.research_context,
             p.content_bundle_id, p.created_at
      FROM posts p
      LEFT JOIN processing_runs pr ON pr.post_id = p.id
      WHERE (p.generation_prompt IS NOT NULL OR p.research_context IS NOT NULL)
        AND pr.id IS NULL
    SQL

    posts = execute(posts_sql)
    return if posts.ntuples == 0

    say "Backfilling #{posts.ntuples} posts with ProcessingRuns..."
    migrated = 0

    posts.each do |row|
      post_id = row["id"]
      research_context = row["research_context"] ? JSON.parse(row["research_context"]) : {}
      tool_log = research_context["tool_log"] || []
      created_at = row["created_at"]

      # Skip if no actual data
      next unless row["generation_prompt"].present? || research_context["research_prompt"].present?

      step_detail = {
        "tool_call_count" => tool_log.length,
        "last_tool" => tool_log.last&.dig("tool"),
        "migrated_from_post" => true,
        "migrated_at" => Time.current.iso8601
      }.to_json

      execute <<~SQL
        INSERT INTO processing_runs (
          post_id, content_bundle_id, job_type, job_id, status,
          research_prompt, research_response, generation_prompt, generation_response,
          phase_1_started_at, phase_1_completed_at, phase_2_started_at, phase_2_completed_at,
          current_step_detail, started_at, completed_at, created_at, updated_at
        ) VALUES (
          #{post_id},
          #{row["content_bundle_id"] || "NULL"},
          'BackfillMigration',
          'backfill-post-#{post_id}',
          'complete',
          #{quote_or_null(research_context["research_prompt"])},
          #{quote_or_null(research_context["research_response"])},
          #{quote_or_null(row["generation_prompt"])},
          #{quote_or_null(row["generation_response"])},
          '#{created_at}'::timestamp - interval '10 minutes',
          '#{created_at}'::timestamp - interval '2 minutes',
          '#{created_at}'::timestamp - interval '2 minutes',
          '#{created_at}'::timestamp,
          '#{step_detail}',
          '#{created_at}'::timestamp - interval '10 minutes',
          '#{created_at}'::timestamp,
          NOW(),
          NOW()
        )
      SQL
      migrated += 1
    end

    say "Backfilled #{migrated} posts"
  end

  def quote_or_null(value)
    value.present? ? quote(value) : "NULL"
  end
end
