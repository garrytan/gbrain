namespace :queue do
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
end
