namespace :queue do
  # Jobs can take up to 15 minutes (OVERALL_TIMEOUT for ProcessJob & PostReingestJob).
  # System monitoring uses 16 minutes as the "something is wrong" threshold.
  JOB_TIMEOUT_THRESHOLD = 16.minutes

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
    # Use 16-minute threshold: jobs can legitimately run for 15 minutes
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

  desc "Show what workers are doing (combines ps + DB queries). Use WATCH=1 for refresh, TAIL=1 for continuous."
  task doing: :environment do
    continuous = ENV["WATCH"] || ENV["TAIL"]
    clear_screen = ENV["WATCH"] && !ENV["TAIL"]

    loop do
      # Capture output for WATCH mode height limiting
      if clear_screen
        require 'io/console'
        term_height = IO.console&.winsize&.first || 40
        output = StringIO.new
        $stdout = output
      end

      puts ""
      puts "=== #{Time.current.strftime('%H:%M:%S')} #{'=' * 50}"
      puts "=== WORKER PROCESSES (ps) ==="
    # Get worker processes from ps - now shows all threads in one line
    # Format: "worker: ProcessJob(#14007) GENERATE | ProcessJob(#14016) INGEST"
    # Or: "worker: idle" when no jobs running
    ps_output = `ps aux | grep "worker:" | grep -v grep`.strip
    if ps_output.empty?
      puts "  No workers running"
      puts "  (Start with: bin/dev or bin/rails solid_queue:start)"
    else
      process_count = 0
      ps_output.each_line do |line|
        process_count += 1
        # Extract everything after "worker: "
        if line =~ /worker:\s+(.+)$/
          jobs_str = $1.strip
          if jobs_str == "idle"
            puts "  Process #{process_count}: idle"
          else
            # Split by " | " for multi-threaded output
            jobs = jobs_str.split(" | ")
            puts "  Process #{process_count}: #{jobs.count} job(s) active"
            jobs.each_with_index do |job_info, i|
              # Parse formats:
              #   New: "ProcessJob(XPost#1234)" or "PostReingestJob(Post#567)"
              #   Old: "ProcessJob(#14007)" or "ProcessJob(#14016, conv_id)"
              if job_info =~ /(\w+)\(([^)]+)\)/
                job_class = $1
                args_str = $2

                # Extract model and ID from args
                # Handles: "XPost#1234", "#1234", "XAccount#1,conv:abc,5tweets"
                if args_str =~ /(\w+)#(\d+)/
                  model_name = $1
                  id = $2.to_i
                  puts "    [#{i+1}] #{job_class}(#{model_name}##{id})"
                  show_job_context(job_class, id, model_name)
                elsif args_str =~ /#?(\d+)/
                  id = $1.to_i
                  puts "    [#{i+1}] #{job_class}(##{id})"
                  show_job_context(job_class, id)
                else
                  puts "    [#{i+1}] #{job_info}"
                end
              else
                puts "    [#{i+1}] #{job_info}"
              end
            end
          end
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

      # For WATCH mode: restore stdout and print truncated output
      if clear_screen
        $stdout = STDOUT
        system("clear")
        lines = output.string.lines
        max_lines = term_height - 1
        if lines.length > max_lines
          puts lines.first(max_lines - 1).join
          puts "... (#{lines.length - max_lines + 1} more lines, use TAIL=1 to see all)"
        else
          puts output.string
        end
      end

      break unless continuous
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

  desc "Show recurring task (cron) status and history"
  task cron: :environment do
    require "fugit"

    puts ""
    puts "=== Recurring Tasks Status === #{Time.current.strftime('%Y-%m-%d %H:%M:%S')}"
    puts ""

    # Check scheduler process
    scheduler = SolidQueue::Process.where(kind: "Scheduler").order(last_heartbeat_at: :desc).first
    if scheduler
      ago = (Time.current - scheduler.last_heartbeat_at).round
      if ago < 60
        puts "Scheduler: ALIVE (pid #{scheduler.pid}, last heartbeat #{ago}s ago)"
      else
        puts "Scheduler: STALE (pid #{scheduler.pid}, last heartbeat #{ago}s ago) ⚠"
      end
    else
      puts "Scheduler: NOT FOUND ❌"
      puts "  Recurring tasks will NOT fire without a scheduler process."
      puts "  Check: bin/rails solid_queue:start"
    end

    # Check dispatcher process (handles recurring task scheduling in Solid Queue)
    dispatcher = SolidQueue::Process.where(kind: "Dispatcher").order(last_heartbeat_at: :desc).first
    if dispatcher
      ago = (Time.current - dispatcher.last_heartbeat_at).round
      if ago < 60
        puts "Dispatcher: ALIVE (pid #{dispatcher.pid}, last heartbeat #{ago}s ago)"
      else
        puts "Dispatcher: STALE (pid #{dispatcher.pid}, last heartbeat #{ago}s ago) ⚠"
      end
    else
      puts "Dispatcher: NOT FOUND ❌"
    end
    puts ""

    # Get all recurring tasks
    tasks = SolidQueue::RecurringTask.order(:key).to_a

    if tasks.empty?
      puts "No recurring tasks configured."
      puts "  (Recurring tasks are only loaded in production. Check config/recurring.yml)"
      puts ""

      # Fall back to showing what's in recurring.yml
      config_path = Rails.root.join("config", "recurring.yml")
      if File.exist?(config_path)
        config = YAML.load_file(config_path)
        env_config = config[Rails.env] || config["production"] || {}
        puts "Tasks defined in recurring.yml (#{Rails.env} / production fallback):"
        env_config.each do |key, cfg|
          schedule = cfg["schedule"]
          cls = cfg["class"] || "(command)"
          puts "  #{key.ljust(38)} #{schedule.to_s.ljust(24)} #{cls}"
        end
      end
      next
    end

    # Header
    puts "%-38s %-24s %-18s %-8s %-18s" % ["Task", "Schedule", "Last Run", "Status", "Next Run"]
    puts "─" * 110

    tasks.each do |task|
      # Parse schedule for next run time
      parsed = Fugit.parse(task.schedule) rescue nil
      next_time = parsed&.next_time&.to_t rescue nil
      next_str = if next_time
        if next_time.to_date == Date.current
          next_time.strftime("%H:%M")
        elsif next_time.to_date == Date.tomorrow
          "tomorrow #{next_time.strftime('%H:%M')}"
        else
          next_time.strftime("%b %d %H:%M")
        end
      else
        "?"
      end

      # Get last CronLog entry
      last_log = CronLog.last_run(task.key)

      # Also check solid_queue_recurring_executions as fallback
      last_sq = SolidQueue::RecurringExecution
        .where(task_key: task.key)
        .order(run_at: :desc)
        .first rescue nil

      if last_log
        ago = time_ago_in_words_short(last_log.started_at)
        last_str = "#{last_log.started_at.strftime('%H:%M')} (#{ago})"
        status_str = last_log.status
        if last_log.status == "error"
          status_str = "error ❌"
        elsif last_log.status == "running"
          status_str = "running ⋯"
        end
      elsif last_sq
        ago = time_ago_in_words_short(last_sq.run_at)
        last_str = "#{last_sq.run_at.strftime('%H:%M')} (#{ago})"
        status_str = "ok (sq)"
      else
        last_str = "never"
        status_str = "—"
      end

      # Check if overdue
      overdue = ""
      if next_time && next_time < Time.current
        overdue_min = ((Time.current - next_time) / 60).round
        overdue = " ⚠ OVERDUE #{overdue_min}m" if overdue_min > 5
      end

      puts "%-38s %-24s %-18s %-8s %-18s%s" % [task.key, task.schedule, last_str, status_str, next_str, overdue]
    end

    # Show recent CronLog history
    puts ""
    puts "=== Recent Cron History (last 24h) ==="
    puts ""

    recent_logs = CronLog.where("started_at >= ?", 24.hours.ago).order(started_at: :desc).limit(30)

    if recent_logs.empty?
      puts "  No CronLog entries in last 24h."
      puts "  (CronLog tracking requires CronRunnable concern in jobs)"
    else
      puts "  %-20s %-38s %-8s %10s  %s" % ["Time", "Task", "Status", "Duration", "Error"]
      puts "  " + "─" * 100
      recent_logs.each do |log|
        time = log.started_at.strftime("%H:%M:%S")
        duration = log.duration_ms ? "#{(log.duration_ms / 1000.0).round(1)}s" : "—"
        error = log.error_message.to_s.truncate(40)
        status_icon = case log.status
          when "success" then "✓"
          when "error" then "✗"
          when "running" then "⋯"
          else "?"
        end
        puts "  %-20s %-38s %s %-6s %10s  %s" % [time, log.task_key, status_icon, log.status, duration, error]
      end
    end
    puts ""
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
  # model_name is optional - extracted from new proctitle format like "ProcessJob(XPost#123)"
  # ═══════════════════════════════════════════════════════════════════════════
  def show_job_context(job_class, id, model_name = nil)
    # Use model_name from proctitle if available, otherwise infer from job_class
    case model_name || infer_model_from_job(job_class)
    when "XPost"
      xpost = XPost.find_by(id: id)
      if xpost
        puts "      #{xpost.text.to_s.truncate(60)}"
        puts "      Step: #{xpost.processing_step}"
        run = ProcessingRun.where(x_post: xpost).order(:created_at).last
        if run
          puts "      Run ##{run.id}: #{run.status} (#{run.outcomes.count} outcomes)"
        end
      end
    when "Post"
      post = Post.find_by(id: id)
      puts "      #{post&.title.to_s.truncate(60)}" if post
    when "ContentMedia"
      media = ContentMedia.find_by(id: id)
      puts "      #{media&.media_type} - #{media&.original_url.to_s.truncate(50)}" if media
    when "ContentSource"
      source = ContentSource.find_by(id: id)
      puts "      #{source&.source_type} - #{source&.title.to_s.truncate(50)}" if source
    when "Bundle", "ContentBundle"
      bundle = ContentBundle.find_by(id: id)
      if bundle
        root_text = bundle.root_content_source&.raw_content.to_s.truncate(50)
        puts "      #{root_text}"
        run = ProcessingRun.where(content_bundle: bundle).order(:created_at).last
        if run
          puts "      Run ##{run.id}: #{run.status}"
        end
      end
    when "XAccount"
      account = XAccount.find_by(id: id)
      puts "      @#{account&.username}" if account
    when "Publication"
      pub = Publication.find_by(id: id)
      puts "      #{pub&.name}" if pub
    end
  end

  # Infer model name from job class when not in proctitle
  def infer_model_from_job(job_class)
    case job_class
    when "ProcessJob" then "XPost"
    when "PostReingestJob", "PostRegenerationJob", "SyncPostToRagJob" then "Post"
    when "ProcessUploadedMediaJob" then "ContentMedia"
    when "ChunkContentJob", "ClassifyContentJob" then "ContentSource"
    when "BundleResyncJob", "EvaluatePostWorthinessJob", "GeneratePostFromBundleJob" then "Bundle"
    when "XIngestionJob", "TweetIngestionJob" then "XAccount"
    when "PublicationSyncJob" then "Publication"
    else nil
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

        # Map generation_status to human-readable step description
        step_label = case post.generation_status
          when "reingesting"         then "🔄 Starting reingest..."
          when "step_1_urls"         then "🔄 Step 1/4: PROCESS URLs (extracting from user_prompt)"
          when "step_2_discovery"    then "🔄 Step 2/4: DISCOVER (finding threads, quotes)"
          when "step_3_parallel_io"  then "🔄 Step 3/4: PARALLEL I/O (crawl URLs, OCR images)"
          when "step_4_generation"   then "🔄 Step 4/4: GENERATE (starting LLM pipeline)"
          when "phase_1_research"    then "🔄 Step 4/4: GENERATE → Phase 1 RESEARCH (agentic planning)"
          when "phase_2_write"       then "🔄 Step 4/4: GENERATE → Phase 2 WRITE (final content)"
          when "generating"          then "🔄 Step 4/4: GENERATE (LLM in progress)"
          when "generated"           then "✅ COMPLETE"
          when "failed"              then "❌ FAILED"
          else post.generation_status
        end
        puts "    Step: #{step_label}"

        # Show ProcessingRun status and Phase 1 tool call progress
        run = ProcessingRun.where(post: post).order(:created_at).last
        if run
          # Show tool call progress for phase_1_research
          if post.generation_status&.start_with?("phase_1")
            detail = run.current_step_detail || {}
            count = detail["tool_call_count"] || 0
            last = detail["last_tool"]
            last_at = detail["last_tool_at"]
            error = detail["last_error"]

            ago = last_at ? "#{(Time.current - Time.parse(last_at)).round}s ago" : ""

            if error
              puts "    Phase 1: #{count} tool calls, last: #{last} #{ago} ❌ #{error.truncate(40)}"
            elsif count > 0
              puts "    Phase 1: #{count} tool calls, last: #{last} #{ago}"
            else
              puts "    Phase 1: starting research..."
            end
          end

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

  # ═══════════════════════════════════════════════════════════════════════════
  # HELPER: Short time ago string
  # ═══════════════════════════════════════════════════════════════════════════
  def time_ago_in_words_short(time)
    seconds = (Time.current - time).to_i
    if seconds < 60
      "#{seconds}s ago"
    elsif seconds < 3600
      "#{(seconds / 60)}m ago"
    elsif seconds < 86400
      "#{(seconds / 3600)}h ago"
    else
      "#{(seconds / 86400)}d ago"
    end
  end
end
