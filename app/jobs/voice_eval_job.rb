# frozen_string_literal: true

# Runs a full eval suite for a WritingVoice via bin/test-lane --eval.
# The eval runs in a separate subprocess with its own DB lane.
#
# No retry — evals are expensive ($2-20 per run), manual retry preferred.
class VoiceEvalJob < ApplicationJob
  self.priority = Priority::Admin::Async

  limits_concurrency to: 1, key: ->(_run_id) { "voice_eval_global" }

  def perform(run_id)
    run = VoiceLabRun.find(run_id)
    return unless run.status == "pending"

    run.update!(status: "running", started_at: Time.current)

    env = {
      "WRITING_VOICE_ID" => run.writing_voice_id.to_s,
      "EVAL_TIER" => run.eval_tier || "quick",
      "EVAL_LABEL" => run.eval_label,
      "VOICE_MODE" => "treatment"
    }

    test_file = "test/evals/#{run.eval_suite}_eval_test.rb"

    # Use file-based output instead of Open3.capture2e pipes.
    # Minitest parallelization forks workers that communicate via DRb unix sockets.
    # Open3.capture2e's pipe management causes the parent minitest process to exit
    # before workers finish reporting, which triggers at_exit hooks that delete
    # the DRb socket file → DRbConnError in workers.
    # File-based output avoids pipe FD inheritance issues entirely.
    output_path = Rails.root.join("tmp", "eval_output_#{run.id}_#{SecureRandom.hex(4)}.log")
    pid = Process.spawn(env, "bin/test-lane", "--eval", test_file,
                        [:out, :err] => [output_path.to_s, "w"],
                        chdir: Rails.root.to_s)

    # Tail the output file and broadcast new content via ActionCable
    log_streamer = stream_log(run.id, output_path)

    _, process_status = Process.wait2(pid)

    # Final broadcast of any remaining output, then stop
    stop_log_streamer(log_streamer, run.id, output_path)

    output = File.read(output_path) rescue ""
    File.delete(output_path) rescue nil

    # Always try to fetch S3 results — even failed evals (e.g. 17/18 passed)
    # have valuable per-test scores, critiques, and baseline comparisons.
    results = begin
      EvalResultStorage.latest(run.eval_label)
    rescue => e
      Rails.logger.warn "[VoiceEvalJob] S3 fetch failed for #{run.eval_label}: #{e.message}"
      nil
    end

    if results
      rich = EvalResultStorage.build_rich_results(results)

      # Attempt to fetch baseline for comparison
      baseline = begin
        EvalResultStorage.previous(run.eval_label)
      rescue => e
        Rails.logger.debug "[VoiceEvalJob] Baseline fetch failed: #{e.message}"
        nil
      end
      rich["baseline"] = EvalResultStorage.compare(results, baseline) if baseline

      # Summarize critiques into actionable voice prompt recommendations (~$0.01 via Haiku)
      if rich["test_cases"]&.any? { |tc| tc["critiques"].present? }
        critique_summary = begin
          EvalCritiqueSummarizer.new(rich).summarize
        rescue => e
          Rails.logger.debug "[VoiceEvalJob] Critique summary failed: #{e.message}"
          nil
        end
        rich["critique_summary"] = critique_summary if critique_summary
      end

      # Status is "completed" if all tests passed, "failed" if any failed
      all_passed = process_status.success?
      error_msg = all_passed ? nil : extract_error(output, process_status.exitstatus)

      run.update!(
        status: all_passed ? "completed" : "failed",
        completed_at: Time.current,
        scores: rich,
        error_message: error_msg&.truncate(2000),
        generation_response: output.last(50_000)
      )
    else
      # No S3 results at all — true failure (crash, infra error, etc.)
      error_msg = process_status.success? \
        ? "Eval completed but results not found in S3"
        : extract_error(output, process_status.exitstatus)

      run.update!(
        status: "failed",
        completed_at: Time.current,
        scores: {},
        error_message: error_msg.truncate(2000),
        generation_response: output.last(50_000)
      )
    end

    Rails.logger.info "[VoiceEvalJob] VoiceLabRun##{run_id} #{run.status} (#{run.eval_suite}/#{run.eval_tier})"
  rescue StandardError => e
    run&.update!(status: "failed", error_message: "#{e.class}: #{e.message}".truncate(2000), completed_at: Time.current) rescue nil
    raise
  end

  def proctitle_description
    "VoiceEvalJob(VoiceLabRun##{arguments.first})"
  end

  private

  # Start a background thread that tails the output file and broadcasts
  # new content to the ActionCable channel every second.
  def stream_log(run_id, output_path)
    Thread.new do
      Thread.current[:offset] = 0
      channel = "voice_lab_log_#{run_id}"
      loop do
        sleep 1
        break if Thread.current[:stop]
        next unless File.exist?(output_path.to_s)

        size = File.size(output_path.to_s) rescue 0
        if size > Thread.current[:offset]
          chunk = File.read(output_path.to_s, size - Thread.current[:offset], Thread.current[:offset]) rescue nil
          if chunk && !chunk.empty?
            Thread.current[:offset] = size
            broadcast_log(channel, content: chunk)
          end
        end
      end
    rescue => e
      Rails.logger.debug "[VoiceEvalJob] Log streamer error: #{e.message}"
    end
  end

  def stop_log_streamer(thread, run_id, output_path)
    return unless thread
    thread[:stop] = true
    thread.join(2) rescue nil

    channel = "voice_lab_log_#{run_id}"

    # Do one final read from where the thread left off
    offset = thread[:offset] || 0
    if File.exist?(output_path.to_s)
      size = File.size(output_path.to_s) rescue 0
      if size > offset
        chunk = File.read(output_path.to_s, size - offset, offset) rescue nil
        broadcast_log(channel, content: chunk) if chunk&.present?
      end
    end
    broadcast_log(channel, done: true)
  end

  def broadcast_log(channel, payload)
    ActionCable.server.broadcast(channel, payload)
  rescue => e
    Rails.logger.debug "[VoiceEvalJob] Broadcast error: #{e.message}"
  end

  def extract_error(output, exit_code)
    # Look for minitest failure/error messages in the tail
    tail = output.last(5000)

    # Match "Failure:" or "Error:" blocks from minitest
    if (match = tail[/(?:Failure|Error):.*$/m])
      return match.strip
    end

    # Match Ruby exception with class name (e.g., "DRb::DRbConnError: message")
    # These appear as: /path.rb:line:in 'method': message (ExceptionClass)
    # or: ExceptionClass: message
    if (match = tail[/[\w:]+Error[:\s].+/])
      return match.strip
    end

    # Match "X runs, Y assertions, Z failures, W errors"
    if (match = tail[/\d+ runs.*\d+ failures.*\d+ errors.*/])
      return match.strip
    end

    # Fallback: last meaningful lines (skip pure "from" backtrace lines)
    meaningful = tail.lines.reject { |l| l.strip.empty? || l.strip.start_with?("from ") }
    last_lines = meaningful.last(5)&.join
    last_lines.presence || "Eval process exited with status #{exit_code}"
  end
end
