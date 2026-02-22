namespace :chat do
  desc "Classify unclassified chat messages into channels via Haiku LLM"
  task classify: :environment do
    log_path = Rails.root.join("log/chat_classify.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      task_start = Time.current
      log.call "=" * 60
      log.call "▶ CHAT MESSAGE CLASSIFICATION"
      log.call "  Log file: #{log_path}"
      log.call "=" * 60

      pending_count = ChatMessage.where(role: "user", classified_at: nil).count
      log.call "  #{pending_count} unclassified user messages"

      if pending_count == 0
        log.call "  Nothing to do"
      else
        service = ChatMessageClassifierService.new(verbose: true)
        stats = service.classify_pending(limit: pending_count)

        log.call ""
        log.call "✓ Classified #{stats[:classified]} of #{stats[:total]} messages"
      end

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "=" * 60
      log.call "✓ CHAT CLASSIFICATION COMPLETE (#{total_duration}s)"
      log.call "=" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
