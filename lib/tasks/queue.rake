namespace :queue do
  # Jobs can take up to 10 minutes (ProcessJob OVERALL_TIMEOUT).
  # System monitoring uses 11 minutes as the "something is wrong" threshold.
  JOB_TIMEOUT_THRESHOLD = 11.minutes

  # All job types that have ProcessingRun tracking
  TRACKED_JOB_TYPES = %w[
    ProcessJob
    PostReingestJob
    TweetIngestionJob
    XIngestionJob
    BundleResyncJob
    PublicationSyncJob
    EvaluatePostWorthinessJob
    GeneratePostFromBundleJob
  ].freeze

  desc "Check if workers are alive"
  task workers: :environment do
    # Use 11-minute threshold: jobs can legitimately run for 10 minutes
    threshold = JOB_TIMEOUT_THRESHOLD.ago
    workers = SolidQueue::Process.where(kind: 'Worker')

    if workers.empty?
      puts '❌ NO WORKERS REGISTERED'
      puts '   Run: bin/dev or bin/rails solid_queue:start'
      exit 1
    end

    dead = workers.where('last_heartbeat_at < ?', threshold)
    alive = workers.where('last_heartbeat_at >= ?', threshold)

    if alive.any?
      puts "✓ #{alive.count} workers alive"
      alive.group_by { |w| w.metadata['queues'] }.each do |queues, ws|
        puts "   #{ws.count}x polling: #{queues}"
      end
    end

    if dead.any?
      puts ""
      puts "❌ #{dead.count} DEAD WORKERS (no heartbeat in 11+ min):"
      dead.each { |w| puts "   #{w.name} - last seen #{((Time.current - w.last_heartbeat_at).to_i / 60.0).round(1)}m ago" }
      puts ""
      puts "   Cleanup: bin/rails runner 'SolidQueue::Process.where(\"last_heartbeat_at < ?\", 11.minutes.ago).destroy_all'"
    end

    if alive.empty? && dead.any?
      puts ""
      puts "All workers are dead. Restart bin/dev or bin/rails solid_queue:start"
      exit 1
    end
  end

  desc "Show what workers are doing (combines ps + DB queries). Use WATCH=1 for continuous refresh."
  task doing: :environment do
    loop do
      system("clear") if ENV["WATCH"]
      puts "=== #{Time.current.strftime('%H:%M:%S')} ===" if ENV["WATCH"]
    puts "=== WORKER PROCESSES ==="
    # Get worker processes from ps
    ps_output = `ps aux | grep "worker:" | grep -v grep`.strip
    if ps_output.empty?
      puts "  No workers showing job activity in ps"
      puts "  (Workers may be idle or process title not updated yet)"
    else
      ps_output.each_line do |line|
        # Extract the "worker: JobName(args)" part
        if line =~ /worker:\s+(\S+)\(([^)]*)\)/
          job_class = $1
          args = $2
          puts "  #{job_class}(#{args})"

          # Try to get more details from DB
          if args =~ /#?(\d+)/
            id = $1.to_i
            show_job_context(job_class, id)
          end
        else
          puts "  #{line.split.last(3).join(' ')}"
        end
      end
    end
    puts ""

    puts "=== CLAIMED JOBS (in progress) ==="
    claimed = SolidQueue::ClaimedExecution.includes(:job).to_a
    if claimed.empty?
      puts "  (none)"
    else
      claimed.each do |c|
        job = c.job
        args = job.arguments["arguments"] rescue []
        duration = ((Time.current - c.created_at) / 60).round(1)
        puts "  #{job.class_name} (#{duration}m)"
        puts "    Args: #{args.inspect.truncate(80)}"
        show_claimed_job_details(job.class_name, args, duration)
      end
    end
    puts ""

    puts "=== RECENT JOB HISTORY ==="
    puts "  (All jobs with ProcessingRun tracking)"
    puts ""
    ProcessingRun.order(created_at: :desc).limit(10).each do |run|
      status_icon = case run.status
        when "complete" then "✓"
        when "failed" then "✗"
        when "running" then "⋯"
        when "timeout" then "⏱"
        when "degraded" then "⚠"
        else "?"
      end
      duration = run.duration_ms ? "#{(run.duration_ms/1000.0).round(1)}s" : "running..."
      final = run.final_step ? " → #{run.final_step.truncate(40)}" : ""

      # Show job type and target
      job_type = run.job_type || "ProcessJob"
      target = if run.x_post
        "XPost: #{run.x_post.text.to_s.truncate(40)}"
      elsif run.post
        "Post: #{run.post.title.to_s.truncate(40)}"
      elsif run.content_bundle
        "Bundle ##{run.content_bundle_id}"
      else
        "(no target)"
      end

      puts "  #{status_icon} #{job_type.ljust(25)} #{run.status.ljust(10)} (#{duration})#{final}"
      puts "    #{target}"

      # Show outcome breakdown by type (parallel I/O work items)
      if run.work_items_total.to_i > 0
        outcomes = run.outcomes.group(:operation_type, :outcome).count
        by_type = outcomes.group_by { |(op, _), _| op }
        summary = by_type.map do |op, grouped|
          success = grouped.select { |(_, outcome), _| outcome == "success" }.sum { |_, count| count }
          total = grouped.sum { |_, count| count }
          "#{op}: #{success}/#{total}"
        end.join(", ")
        puts "    Work: #{summary}"
      end
    end

      break unless ENV["WATCH"]
      sleep 3
    end
  end

  desc "Show queue status (one-time)"
  task status: :environment do
    puts "=== Solid Queue Status ==="
    puts "Ready:     %5d  (waiting for worker)" % SolidQueue::ReadyExecution.count
    puts "Claimed:   %5d  (currently processing)" % SolidQueue::ClaimedExecution.count
    puts "Scheduled: %5d  (delayed/recurring)" % SolidQueue::ScheduledExecution.count
    puts "Failed:    %5d  (needs attention)" % SolidQueue::FailedExecution.count
    puts "Completed: %5d  (finished today)" % SolidQueue::Job.where("finished_at >= ?", Time.current.beginning_of_day).count
    puts ""

    puts "=== Pending By Job Type ==="
    SolidQueue::Job.where(finished_at: nil).group(:class_name).count.sort_by { |_, v| -v }.each do |name, count|
      puts "  %-40s %5d" % [name, count]
    end
    puts ""

    puts "=== Completed Today By Job Type ==="
    SolidQueue::Job.where("finished_at >= ?", Time.current.beginning_of_day).group(:class_name).count.sort_by { |_, v| -v }.each do |name, count|
      puts "  %-40s %5d" % [name, count]
    end
    puts ""

    if SolidQueue::FailedExecution.any?
      puts "=== Recent Failures ==="
      SolidQueue::FailedExecution.includes(:job).order(created_at: :desc).limit(5).each do |f|
        job = f.job
        args = job.arguments["arguments"] rescue []
        puts "  #{job.class_name}"
        puts "    error: #{f.error['message']}"
        puts "    args: #{args.inspect}"
      end
    end
  end

  desc "Watch queue status (refreshes every 3s)"
  task watch: :environment do
    loop do
      system("clear")
      puts "=== Solid Queue Status === #{Time.current.strftime('%H:%M:%S')} (Ctrl+C to stop)"
      puts ""
      puts "Ready:     %5d" % SolidQueue::ReadyExecution.count
      puts "Claimed:   %5d" % SolidQueue::ClaimedExecution.count
      puts "Scheduled: %5d" % SolidQueue::ScheduledExecution.count
      puts "Failed:    %5d" % SolidQueue::FailedExecution.count
      puts "Done today:%5d" % SolidQueue::Job.where("finished_at >= ?", Time.current.beginning_of_day).count
      puts ""

      puts "=== Pending By Job Type ==="
      SolidQueue::Job.where(finished_at: nil).group(:class_name).count.sort_by { |_, v| -v }.each do |name, count|
        puts "  %-40s %5d" % [name, count]
      end
      puts ""

      puts "=== Currently Processing ==="
      claimed = SolidQueue::ClaimedExecution.includes(:job).limit(10).to_a
      if claimed.any?
        claimed.each do |c|
          job = c.job
          args = job.arguments["arguments"] rescue []
          puts "  #{job.class_name} (#{((Time.current - c.created_at) / 60).round(1)}m)"
          puts "    args: #{args.inspect}"
        end
      else
        puts "  (none)"
      end
      puts ""

      puts "=== Next Up (Ready) ==="
      ready = SolidQueue::ReadyExecution.includes(:job).limit(5).to_a
      if ready.any?
        ready.each do |r|
          job = r.job
          args = job.arguments["arguments"] rescue []
          puts "  #{job.class_name}"
          puts "    args: #{args.inspect}"
        end
      else
        puts "  (none)"
      end
      puts ""

      puts "=== Recent Failures ==="
      failed = SolidQueue::FailedExecution.includes(:job).order(created_at: :desc).limit(5).to_a
      if failed.any?
        failed.each do |f|
          job = f.job
          args = job.arguments["arguments"] rescue []
          puts "  #{job.class_name}"
          puts "    error: #{f.error['message']}"
          puts "    args: #{args.inspect}"
        end
      else
        puts "  (none)"
      end

      sleep 3
    end
  end

  desc "Retry all failed jobs"
  task retry_failed: :environment do
    count = SolidQueue::FailedExecution.count
    if count == 0
      puts "No failed jobs to retry."
    else
      puts "Retrying #{count} failed jobs..."
      SolidQueue::FailedExecution.find_each(&:retry)
      puts "Done."
    end
  end

  desc "Clear all failed jobs without retrying"
  task clear_failed: :environment do
    count = SolidQueue::FailedExecution.count
    if count == 0
      puts "No failed jobs to clear."
    else
      puts "Clearing #{count} failed jobs..."
      SolidQueue::FailedExecution.destroy_all
      puts "Done."
    end
  end

  desc "Show detailed failure info"
  task failures: :environment do
    SolidQueue::FailedExecution.includes(:job).order(created_at: :desc).limit(20).each do |f|
      puts "=== #{f.job.class_name} ==="
      puts "Failed at: #{f.created_at}"
      puts "Error: #{f.error['message']}"
      puts "Backtrace:"
      f.error['backtrace']&.first(5)&.each { |line| puts "  #{line}" }
      puts ""
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # HELPER: Show context for a job from worker process output
  # ═══════════════════════════════════════════════════════════════════════════
  def show_job_context(job_class, id)
    case job_class
    when "ProcessJob"
      xpost = XPost.find_by(id: id)
      if xpost
        puts "    XPost: #{xpost.text.to_s.truncate(60)}"
        puts "    Step: #{xpost.processing_step}"
        run = ProcessingRun.where(x_post: xpost).order(:created_at).last
        if run
          puts "    Run ##{run.id}: #{run.status} (#{run.outcomes.count} outcomes)"
        end
      end
    when "PostReingestJob", "PostRegenerationJob"
      post = Post.find_by(id: id)
      puts "    Post: #{post&.title.to_s.truncate(60)}" if post
    when "ChunkContentJob"
      puts "    Chunking content for embedding"
    when "EvaluatePostWorthinessJob", "GeneratePostFromBundleJob"
      bundle = ContentBundle.find_by(id: id)
      if bundle
        root_text = bundle.root_content_source&.raw_content.to_s.truncate(50)
        puts "    Bundle ##{id}: #{root_text}"
        run = ProcessingRun.where(content_bundle: bundle, job_type: job_class).order(:created_at).last
        if run
          puts "    Run ##{run.id}: #{run.status}"
        end
      end
    when "BundleResyncJob"
      bundle = ContentBundle.find_by(id: id)
      if bundle
        puts "    Bundle ##{id} (#{bundle.content_sources.count} sources)"
      end
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # HELPER: Show detailed info for claimed jobs
  # ═══════════════════════════════════════════════════════════════════════════
  def show_claimed_job_details(job_class, args, duration)
    case job_class
    when "ProcessJob"
      xpost_id = args[0]
      xpost = XPost.find_by(id: xpost_id)
      if xpost
        puts "    XPost: #{xpost.text.to_s.truncate(60)}"
        step_label = case xpost.processing_step
          when "pending"               then "⏳ Step 0: PENDING"
          when "ingesting"             then "🔄 Step 1: INGEST (ThreadIngestionService)"
          when "ingested"              then "✓  Step 1: INGEST complete"
          when "parallel_io"           then "🔄 Step 2: PARALLEL I/O (URLs, videos, OCR)"
          when "checking_completeness" then "🔄 Step 3: CHECK COMPLETENESS"
          when "bundle_ready"          then "✓  Step 3: Bundle ready"
          when "evaluating"            then "🔄 Step 4: EVALUATE WORTHINESS (LLM)"
          when "worthy"                then "✓  Step 4: Worthy"
          when "not_worthy"            then "✗  Step 4: Not worthy"
          when "generating"            then "🔄 Step 5: GENERATE POST (LLM)"
          when "complete"              then "✅ COMPLETE"
          when "corpus_only"           then "📚 CORPUS ONLY (pre-2026)"
          when "skipped"               then "⏭  SKIPPED (non-Garry)"
          when "failed"                then "❌ FAILED"
          else xpost.processing_step
        end
        puts "    Step: #{step_label}"
        puts "    Error: #{xpost.processing_error.to_s.truncate(60)}" if xpost.processing_error.present?

        # Show ProcessingRun status for parallel_io step
        if xpost.processing_step == "parallel_io"
          run = ProcessingRun.where(x_post: xpost).order(:created_at).last
          if run
            show_parallel_io_status(run, duration, 10.minutes)
          end
        end
      end
    when "PostReingestJob"
      post = Post.find_by(id: args[0])
      if post
        puts "    Post: #{post.title.to_s.truncate(60)}"
        puts "    Status: #{post.generation_status}"

        # Show ProcessingRun status
        run = ProcessingRun.where(post: post).order(:created_at).last
        if run
          show_parallel_io_status(run, duration, 15.minutes)
        end

        # Show log file
        log_path = Rails.root.join("log/parallel_io/post_#{post.id}.log")
        puts "    Log: #{log_path}" if File.exist?(log_path)
      end
    when "PostRegenerationJob"
      post = Post.find_by(id: args[0])
      puts "    Post: #{post&.title.to_s.truncate(60)}" if post
    when "TweetIngestionJob"
      x_account_id, conversation_id, tweet_ids = args
      x_account = XAccount.find_by(id: x_account_id)
      puts "    Account: @#{x_account&.username}"
      puts "    Conversation: #{conversation_id}"
      puts "    Tweets: #{tweet_ids&.count || 0}"

      # Show XPosts being processed
      xposts = XPost.where(tweet_id: tweet_ids).limit(5)
      xposts.each do |xp|
        status = xp.content_bundle_id ? "✓ bundled" : "⋯ pending"
        puts "      #{status} #{xp.text.to_s.truncate(50)}"
      end
      puts "      ... and #{tweet_ids.count - 5} more" if tweet_ids&.count.to_i > 5

      # Show any videos being transcribed
      videos = ContentMedia.needs_transcript
        .joins(:content_source)
        .where(content_sources: { conversation_id: conversation_id })
      if videos.any?
        puts "    Videos transcribing: #{videos.count}"
      end

      # Show ProcessingRun
      run = ProcessingRun.where(job_type: "TweetIngestionJob").running.order(:created_at).last
      if run
        puts "    Run ##{run.id}: #{run.status} (#{run.outcomes.count} outcomes)"
      end
    when "XIngestionJob"
      x_account_id = args[0]
      x_account = XAccount.find_by(id: x_account_id)
      puts "    Account: @#{x_account&.username}"

      # Show ProcessingRun
      run = ProcessingRun.where(job_type: "XIngestionJob").running.order(:created_at).last
      if run
        puts "    Run ##{run.id}: #{run.status}"
        if run.outcomes.any?
          puts "    API calls: #{run.outcomes.where(operation_type: 'x_api').count}"
          puts "    Classification: #{run.outcomes.where(operation_type: 'classify').count}"
        end
      end
    when "EvaluatePostWorthinessJob"
      bundle_id = args[0]
      bundle = ContentBundle.find_by(id: bundle_id)
      if bundle
        root_text = bundle.root_content_source&.raw_content.to_s.truncate(50)
        puts "    Bundle ##{bundle_id}: #{root_text}"

        # Show ProcessingRun
        run = ProcessingRun.where(content_bundle: bundle, job_type: "EvaluatePostWorthinessJob").running.order(:created_at).last
        if run
          puts "    Run ##{run.id}: #{run.status} (LLM evaluation)"
        end
      end
    when "GeneratePostFromBundleJob"
      bundle_id = args[0]
      bundle = ContentBundle.find_by(id: bundle_id)
      if bundle
        root_text = bundle.root_content_source&.raw_content.to_s.truncate(50)
        puts "    Bundle ##{bundle_id}: #{root_text}"

        # Show ProcessingRun
        run = ProcessingRun.where(content_bundle: bundle, job_type: "GeneratePostFromBundleJob").running.order(:created_at).last
        if run
          puts "    Run ##{run.id}: #{run.status} (LLM generation)"
        end
      end
    when "BundleResyncJob"
      bundle_id = args[0]
      bundle = ContentBundle.find_by(id: bundle_id)
      if bundle
        puts "    Bundle ##{bundle_id} (#{bundle.content_sources.count} sources)"

        # Show ProcessingRun
        run = ProcessingRun.where(content_bundle: bundle, job_type: "BundleResyncJob").running.order(:created_at).last
        if run
          puts "    Run ##{run.id}: #{run.status} (#{run.outcomes.count} outcomes)"
          show_outcome_summary(run)
        end
      end
    when "PublicationSyncJob"
      publication_id = args[0]
      publication = Publication.find_by(id: publication_id) rescue nil
      if publication
        puts "    Publication: #{publication.name}"

        # Show ProcessingRun
        run = ProcessingRun.where(job_type: "PublicationSyncJob").running.order(:created_at).last
        if run
          puts "    Run ##{run.id}: #{run.status} (#{run.outcomes.count} outcomes)"
          show_outcome_summary(run)
        end
      end
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # HELPER: Show outcome summary for a run
  # ═══════════════════════════════════════════════════════════════════════════
  def show_outcome_summary(run)
    return unless run.outcomes.any?

    by_type = run.outcomes.group(:operation_type).count
    by_status = run.outcomes.group(:outcome).count

    puts "    Operations: #{by_type.map { |k, v| "#{k}=#{v}" }.join(', ')}"
    puts "    Results: #{by_status.map { |k, v| "#{k}=#{v}" }.join(', ')}"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # HELPER: Show comprehensive parallel I/O status for a ProcessingRun
  # ═══════════════════════════════════════════════════════════════════════════
  def show_parallel_io_status(run, elapsed_min, timeout)
    outcomes = run.outcomes.order(:created_at)

    # Group by status (using the new status field if available, fallback to outcome)
    completed = outcomes.where(status: "success").or(outcomes.where(status: nil, outcome: "success"))
    running = outcomes.where(status: "running")
    failed = outcomes.where(status: "failed").or(outcomes.where(status: nil).where.not(outcome: "success"))
    pending_outcomes = outcomes.where(status: "pending")

    # Calculate remaining time
    timeout_min = (timeout.to_i / 60.0).round(1)
    remaining_min = (timeout_min - elapsed_min).round(1)

    w = 70  # Table width
    puts ""
    puts "    ┌#{'─' * w}┐"
    puts "    │ WORK ITEMS#{' ' * (w - 11)}│"
    puts "    ├#{'─' * w}┤"

    # ═══════════════════════════════════════════════════════════════════════════
    # COMPLETED
    # ═══════════════════════════════════════════════════════════════════════════
    total_duration = 0
    puts "    │ ✓ COMPLETED (#{completed.count})#{' ' * (w - 18 - completed.count.to_s.length)}│"
    completed.limit(5).each do |o|
      desc = (o.target_url || o.operation_type).to_s.truncate(42)
      duration_s = o.duration_ms ? (o.duration_ms / 1000.0).round(1) : 0
      total_duration += duration_s
      puts "    │   #{o.operation_type.to_s.ljust(16)} #{desc.ljust(42)} #{format('%6.1fs', duration_s)} │"
    end
    if completed.count > 5
      puts "    │   ... and #{completed.count - 5} more#{' ' * (w - 20 - (completed.count - 5).to_s.length)}│"
    end
    if completed.count > 0
      puts "    │#{' ' * (w - 20)}subtotal: #{format('%6.1fs', total_duration)} │"
    end

    puts "    ├#{'─' * w}┤"

    # ═══════════════════════════════════════════════════════════════════════════
    # RUNNING
    # ═══════════════════════════════════════════════════════════════════════════
    puts "    │ ⋯ RUNNING (#{running.count})#{' ' * (w - 27 - running.count.to_s.length)}ELAPSED │"
    running.each do |o|
      desc = (o.target_url || o.operation_type).to_s.truncate(48)
      elapsed = o.started_at ? "#{((Time.current - o.started_at)).round}s" : "?"
      puts "    │   #{o.operation_type.to_s.ljust(16)} #{desc.ljust(48)} #{elapsed.rjust(6)} │"
    end
    if running.empty?
      puts "    │   (none)#{' ' * (w - 10)}│"
    end

    puts "    ├#{'─' * w}┤"

    # ═══════════════════════════════════════════════════════════════════════════
    # FAILED
    # ═══════════════════════════════════════════════════════════════════════════
    puts "    │ ✗ FAILED (#{failed.count})#{' ' * (w - 14 - failed.count.to_s.length)}│"
    failed.limit(3).each do |o|
      desc = (o.target_url || o.operation_type).to_s.truncate(35)
      error = (o.error_message || o.outcome || "unknown").to_s.truncate(20)
      puts "    │   #{o.operation_type.to_s.ljust(16)} #{desc.ljust(35)} #{error.ljust(20)} │"
    end
    if failed.count > 3
      puts "    │   ... and #{failed.count - 3} more#{' ' * (w - 20 - (failed.count - 3).to_s.length)}│"
    end
    if failed.empty?
      puts "    │   (none)#{' ' * (w - 10)}│"
    end

    puts "    └#{'─' * w}┘"

    # Summary
    total = completed.count + running.count + failed.count
    puts "    Progress: #{completed.count} done, #{running.count} running, #{failed.count} failed = #{total} total"
    puts "    Time: #{elapsed_min}m elapsed, #{remaining_min}m remaining (#{timeout_min}m timeout)"
  end
end
