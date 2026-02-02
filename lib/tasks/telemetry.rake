namespace :telemetry do
  desc "Backfill ProcessingRun records from existing Post data (also runs in migration)"
  task backfill: :environment do
    posts_to_migrate = Post.where.not(generation_prompt: nil)
                           .or(Post.where.not(research_context: nil))
                           .left_joins(:processing_runs)
                           .where(processing_runs: { id: nil })

    total = posts_to_migrate.count
    if total == 0
      puts "No posts need backfill - all posts with generation data already have ProcessingRuns"
      next
    end

    puts "Backfilling #{total} posts with ProcessingRuns..."
    migrated = 0
    errors = 0

    posts_to_migrate.find_each.with_index do |post, idx|
      begin
        research_context = post.research_context || {}
        tool_log = research_context["tool_log"] || []

        next unless post.generation_prompt.present? || research_context["research_prompt"].present?

        ProcessingRun.create!(
          post: post,
          content_bundle: post.content_bundle,
          job_type: "BackfillMigration",
          job_id: "backfill-post-#{post.id}",
          status: "complete",
          research_prompt: research_context["research_prompt"],
          research_response: research_context["research_response"],
          generation_prompt: post.generation_prompt,
          generation_response: post.generation_response,
          phase_1_started_at: post.created_at - 10.minutes,
          phase_1_completed_at: post.created_at - 2.minutes,
          phase_2_started_at: post.created_at - 2.minutes,
          phase_2_completed_at: post.created_at,
          current_step_detail: {
            "tool_call_count" => tool_log.length,
            "last_tool" => tool_log.last&.dig("tool"),
            "migrated_from_post" => true,
            "migrated_at" => Time.current.iso8601
          },
          started_at: post.created_at - 10.minutes,
          completed_at: post.created_at
        )
        migrated += 1

        if (idx + 1) % 50 == 0
          puts "  Progress: #{idx + 1}/#{total} (#{migrated} migrated, #{errors} errors)"
        end
      rescue => e
        errors += 1
        puts "  Error migrating Post##{post.id}: #{e.message}"
      end
    end

    puts "Done: #{migrated} migrated, #{errors} errors"
  end

  desc "Verify migration completeness"
  task verify: :environment do
    posts_with_data = Post.where.not(generation_prompt: nil)
                          .or(Post.where.not(research_context: nil))
                          .count
    posts_missing = Post.where.not(generation_prompt: nil)
                        .or(Post.where.not(research_context: nil))
                        .left_joins(:processing_runs)
                        .where(processing_runs: { id: nil })
                        .count

    puts "Posts with generation data: #{posts_with_data}"
    puts "Posts missing ProcessingRun: #{posts_missing}"

    if posts_missing > 0
      puts ""
      puts "Run 'rake telemetry:backfill' to create ProcessingRuns for these posts"
    else
      puts ""
      puts "✓ All posts have ProcessingRun records"
    end
  end

  desc "Show telemetry stats"
  task stats: :environment do
    puts "=== ProcessingRun Statistics ==="
    puts ""

    total = ProcessingRun.count
    puts "Total ProcessingRuns: #{total}"
    puts ""

    puts "By Job Type:"
    ProcessingRun.group(:job_type).count.sort_by { |_, v| -v }.each do |type, count|
      puts "  #{type.ljust(30)} #{count}"
    end
    puts ""

    puts "By Status:"
    ProcessingRun.group(:status).count.each do |status, count|
      puts "  #{status.ljust(15)} #{count}"
    end
    puts ""

    # Recent runs with telemetry
    with_telemetry = ProcessingRun.where("current_step_detail->>'tool_call_count' IS NOT NULL").count
    puts "Runs with tool call telemetry: #{with_telemetry}/#{total}"

    # Runs with phase timing
    with_phase_1 = ProcessingRun.where.not(phase_1_completed_at: nil).count
    with_phase_2 = ProcessingRun.where.not(phase_2_completed_at: nil).count
    puts "Runs with Phase 1 timing: #{with_phase_1}"
    puts "Runs with Phase 2 timing: #{with_phase_2}"
    puts ""

    # Average phase durations
    if with_phase_1 > 0
      avg_phase_1 = ProcessingRun
        .where.not(phase_1_started_at: nil, phase_1_completed_at: nil)
        .average("EXTRACT(EPOCH FROM (phase_1_completed_at - phase_1_started_at))")
        &.round(1)
      puts "Average Phase 1 duration: #{avg_phase_1}s" if avg_phase_1
    end

    if with_phase_2 > 0
      avg_phase_2 = ProcessingRun
        .where.not(phase_2_started_at: nil, phase_2_completed_at: nil)
        .average("EXTRACT(EPOCH FROM (phase_2_completed_at - phase_2_started_at))")
        &.round(1)
      puts "Average Phase 2 duration: #{avg_phase_2}s" if avg_phase_2
    end
  end
end
