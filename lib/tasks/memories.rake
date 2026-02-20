# frozen_string_literal: true

namespace :memories do
  # ============================================================
  # memories:backfill_applications
  #
  # Extracts UserMemory records from existing membership applications.
  # Uses Haiku LLM to identify facts, preferences, and civic context
  # from essay fields (grew_up, civic_anger_story, most_broken,
  # influential_leader).
  #
  # Idempotent: skips memberships already extracted (keyed on
  # source_context: "membership_application:{id}").
  #
  # Kill file: touch tmp/.kill.memory_backfill
  # ============================================================
  desc "Backfill UserMemory records from membership application essays"
  task backfill_applications: :environment do
    include GracefulShutdown

    log_path = Rails.root.join("log/memory_backfill.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      ts = Time.current.strftime("%H:%M:%S.%L")
      line = "[#{ts}] #{msg}"
      puts line
      log_file.puts(line)
    }

    def kill_file_name; "memory_backfill"; end

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ MEMORY BACKFILL FROM APPLICATIONS"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.memory_backfill"
      log.call "═" * 60

      # Find memberships with essay content
      log.call ""
      log.call "▶ Finding memberships with essay data"
      log.call "─" * 60

      memberships = Membership.where(status: %w[applied approved active])
                              .where.not(grew_up: [nil, ""])
                              .includes(:user)
                              .order(:id)

      total = memberships.count
      log.call "  #{total} memberships with essay data"

      # Pre-filter already-extracted ones to avoid N+1 exists? queries
      already_extracted_ids = UserMemory
        .where("source_context LIKE 'membership_application:%'")
        .pluck(Arel.sql("DISTINCT CAST(REPLACE(source_context, 'membership_application:', '') AS INTEGER)"))

      to_process = memberships.reject { |m| already_extracted_ids.include?(m.id) }
      log.call "  #{already_extracted_ids.size} already extracted, #{to_process.size} to process"

      if to_process.any?
        sample = to_process.first
        log.call "  Sample [Membership:#{sample.id}] grew_up: #{sample.grew_up.to_s.truncate(80).inspect}"
      end

      if to_process.empty?
        log.call ""
        log.call "✓ Nothing to do"
        next
      end

      # Process each membership
      log.call ""
      log.call "▶ Extracting memories"
      log.call "─" * 60

      processed = 0
      created_total = 0
      errors = 0
      step_start = Time.current

      to_process.each do |membership|
        if should_stop?
          log_shutdown(log)
          report_shutdown(processed: processed, remaining: to_process.size - processed, log_method: log)
          break
        end

        processed += 1

        begin
          extractor = ApplicationMemoryExtractor.new(membership.user, verbose: true)
          memories = extractor.extract!
          created_total += memories.size

          if processed <= 10 || processed % 100 == 0 || processed == to_process.size
            elapsed = Time.current - step_start
            rate = processed > 0 ? (elapsed / processed) : 0
            remaining = (to_process.size - processed) * rate
            eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
            pct = ((processed.to_f / to_process.size) * 100).round(1)
            log.call "  → [#{processed}/#{to_process.size}] (#{pct}%)#{eta} [Membership:#{membership.id}] #{membership.user.name.to_s.truncate(30)} - #{memories.size} memories"
          end
        rescue => e
          errors += 1
          log.call "  ✗ [Membership:#{membership.id}] #{e.class}: #{e.message}"
          log.call e.backtrace.first(3).map { |l| "    #{l}" }.join("\n")
        end
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ MEMORY BACKFILL COMPLETE (#{total_duration}s)"
      log.call "  Processed: #{processed}, Memories created: #{created_total}, Errors: #{errors}"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).map { |l| "  #{l}" }.join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
