# frozen_string_literal: true

require "fileutils"
require "securerandom"

# EvalLogger provides visual logging for LLM calls during eval tests
# Use this when EVAL_VERBOSE=1 to see full inputs and outputs
#
# Format follows the visual log standard:
# - Double-line separators (═══) for major tasks
# - Single-line separators (───) for sections
# - Timestamps with milliseconds
# - Status symbols: ▶ start, ✓ success, ✗ failure
#
# Persistent logging:
# - When running evals, logs are automatically saved to log/evals/
# - Filename format: YYYYMMDD-[test-name]-[4-random-chars].txt
# - Contains FULL untruncated LLM inputs/outputs
module EvalLogger
  DOUBLE_LINE = "═" * 70
  SINGLE_LINE = "─" * 70
  def self.eval_log_dir
    @eval_log_dir ||= Rails.root.join("log/evals")
  end

  class << self
    def enabled?
      ENV["EVAL_VERBOSE"] == "1"
    end

    # ============================================================
    # Persistent File Logging
    # ============================================================

    # Start a persistent log file for a test
    def start_persistent_log(test_name)
      return unless enabled?

      # Close any existing log file
      close_persistent_log

      @current_test_name = sanitize_name(test_name)
      @log_path = generate_log_path(@current_test_name)
      @log_start_time = Time.current

      FileUtils.mkdir_p(eval_log_dir)
      @log_file = File.open(@log_path, "w")
      @log_file.sync = true

      log_output(DOUBLE_LINE)
      log_output("EVAL: #{test_name}")
      log_output(DOUBLE_LINE)
      log_output("Started: #{@log_start_time.strftime('%Y-%m-%d %H:%M:%S')}")
      log_output("Log file: #{@log_path}")
      log_output("")
    end

    # Close the persistent log file
    def close_persistent_log(passed: nil, failures: nil)
      return unless @log_file

      duration = Time.current - @log_start_time if @log_start_time

      log_output("")
      log_output(DOUBLE_LINE)
      log_output("RESULT")
      log_output(DOUBLE_LINE)

      if !passed.nil?
        log_output("Status: #{passed ? 'PASSED' : 'FAILED'}")
        if failures&.any?
          log_output("Failures:")
          failures.each do |f|
            error_msg = f[:error] || f["error"] || f.to_s
            log_output("  - #{f[:type] || f['type']}: #{error_msg}")
          end
        end
      end

      log_output("Duration: #{format_duration(duration)}") if duration
      log_output("")

      @log_file.close
      puts "  Eval log saved: #{@log_path}"

      @log_file = nil
      @log_path = nil
      @current_test_name = nil
      @log_start_time = nil
    end

    # Get current log file path (for reference)
    def current_log_path
      @log_path
    end

    def timestamp
      Time.current.strftime("[%H:%M:%S.%L]")
    end

    # Log the start of an LLM call
    def llm_start(service_name, phase: nil)
      return unless enabled?

      phase_str = phase ? " (#{phase})" : ""
      log_output("")
      log_output(DOUBLE_LINE)
      log_output("▶ LLM CALL: #{service_name}#{phase_str}")
      log_output(SINGLE_LINE)
      $stdout.flush
    end

    # Log the input to an LLM call - FULL UNTRUNCATED
    # All input lines prefixed with "IN:|" for easy grep filtering
    def llm_input(system: nil, messages: nil, tools: nil, tool_choice: nil)
      return unless enabled?

      log_input("INPUT:")

      if system.present?
        log_input("  System:")
        log_input(indent_text(system, 4))
      end

      if messages.present?
        messages.each_with_index do |msg, i|
          role = msg[:role] || msg["role"]
          content = msg[:content] || msg["content"]

          if content.is_a?(Array)
            # Multi-part message (text + tool_use + tool_result)
            content.each do |part|
              type = part[:type] || part["type"]
              case type
              when "text"
                text = part[:text] || part["text"]
                log_input("  #{role.to_s.capitalize} [#{i}]:")
                log_input(indent_text(text, 4))
              when "tool_use"
                name = part[:name] || part["name"]
                input = part[:input] || part["input"]
                log_input("  #{role.to_s.capitalize} [#{i}]: Tool call: #{name}")
                log_input("    Input:")
                log_input(indent_text(JSON.pretty_generate(input), 6))
              when "tool_result"
                tool_id = part[:tool_use_id] || part["tool_use_id"]
                result = part[:content] || part["content"]
                log_input("  #{role.to_s.capitalize} [#{i}]: Tool result for #{tool_id}")
                log_input("    Result:")
                log_input(indent_text(result.to_s, 6))
              end
            end
          else
            log_input("  #{role.to_s.capitalize} [#{i}]:")
            log_input(indent_text(content.to_s, 4))
          end
        end
      end

      if tools.present?
        log_input("  Tools:")
        tools.each do |t|
          if t.is_a?(Hash)
            name = t[:name] || t["name"]
            desc = t[:description] || t["description"]
            log_input("    - #{name}: #{desc&.truncate(100)}")
          else
            log_input("    - #{t}")
          end
        end
      end

      if tool_choice.present?
        log_input("  Tool choice: #{tool_choice.inspect}")
      end

      log_output(SINGLE_LINE)
      $stdout.flush
    end

    # Log the output from an LLM call - FULL UNTRUNCATED
    # All output lines prefixed with "OUT:|" for easy grep filtering
    def llm_output(response, duration_ms: nil)
      return unless enabled?

      log_llm_out("OUTPUT:")

      if response[:content].present?
        log_llm_out("  Content:")
        log_llm_out(indent_text(response[:content], 4))
      end

      if response[:tool_use].present?
        response[:tool_use].each do |tool|
          name = tool[:name] || tool["name"]
          input = tool[:input] || tool["input"]
          log_llm_out("  Tool: #{name}")
          log_llm_out("    Input:")
          log_llm_out(indent_text(JSON.pretty_generate(input), 6))
        end
      end

      if response[:usage].present?
        input_tokens = response[:usage][:input_tokens] || response[:usage]["input_tokens"]
        output_tokens = response[:usage][:output_tokens] || response[:usage]["output_tokens"]
        log_llm_out("  Tokens: #{input_tokens} in / #{output_tokens} out")
      end

      if response[:metadata].present?
        meta = response[:metadata]
        input_tokens = meta[:input_tokens] || meta["input_tokens"]
        output_tokens = meta[:output_tokens] || meta["output_tokens"]
        if input_tokens || output_tokens
          log_llm_out("  Tokens: #{input_tokens || '?'} in / #{output_tokens || '?'} out")
        end
      end

      $stdout.flush
    end

    # Log the completion of an LLM call
    def llm_complete(service_name, duration_s: nil, tokens: nil, success: true,
                     output_tokens: nil, max_tokens: nil, stop_reason: nil)
      return unless enabled?

      status = success ? "✓" : "✗"
      status_word = success ? "COMPLETE" : "FAILED"

      stats = []
      stats << "tokens=#{tokens}" if tokens
      stats << "out=#{output_tokens}/#{max_tokens}" if output_tokens && max_tokens
      stats << "stop=#{stop_reason}" if stop_reason
      stats << "(#{format_duration(duration_s)})" if duration_s

      log_output(DOUBLE_LINE)
      log_output("#{status} LLM #{status_word}: #{service_name}#{stats.any? ? "  " + stats.join(" ") : ""}")
      log_output("")
      $stdout.flush
    end

    # Log a task start (non-LLM)
    def task_start(name)
      return unless enabled?

      log_output("")
      log_output(DOUBLE_LINE)
      log_output("▶ TASK START: #{name}")
      log_output(SINGLE_LINE)
      $stdout.flush
    end

    # Log a task completion
    def task_complete(name, duration_s: nil, stats: {}, success: true)
      return unless enabled?

      status = success ? "✓" : "✗"
      status_word = success ? "COMPLETE" : "FAILED"

      stat_strs = stats.map { |k, v| "#{k}=#{v}" }
      stat_strs << "(#{format_duration(duration_s)})" if duration_s

      log_output(DOUBLE_LINE)
      log_output("#{status} TASK #{status_word}: #{name}#{stat_strs.any? ? "  " + stat_strs.join(" ") : ""}")
      log_output("")
      $stdout.flush
    end

    # Log a step within a task
    def step(message, **metadata)
      return unless enabled?

      meta_str = metadata.map { |k, v| "#{k}=#{v}" }.join(" ")
      meta_str = "  #{meta_str}" if meta_str.present?

      log_output("#{timestamp}   → #{message}#{meta_str}")
      $stdout.flush
    end

    # Log an error
    def error(message, exception: nil)
      return unless enabled?

      log_output("#{timestamp}   ✗ ERROR: #{message}")
      if exception
        log_output("    #{exception.class}: #{exception.message}")
        log_output("    #{exception.backtrace.first(5).join("\n    ")}")
      end
      $stdout.flush
    end

    private

    def sanitize_name(name)
      name.to_s.gsub(/[^a-zA-Z0-9_-]/, "_").truncate(50, omission: "")
    end

    def generate_log_path(test_name)
      date = Time.current.strftime("%Y%m%d")
      random = SecureRandom.hex(2) # 4 chars
      eval_log_dir.join("#{date}-#{test_name}-#{random}.txt")
    end

    # Write to both stdout and file (if open)
    def log_output(message)
      puts message
      @log_file&.puts(message)
    end

    # Write input with IN:| prefix for easy filtering
    def log_input(message)
      prefixed = message.to_s.lines.map { |line| "IN:|#{line}" }.join
      puts prefixed
      @log_file&.puts(prefixed)
    end

    # Write LLM output with OUT:| prefix for easy filtering
    def log_llm_out(message)
      prefixed = message.to_s.lines.map { |line| "OUT:|#{line}" }.join
      puts prefixed
      @log_file&.puts(prefixed)
    end

    # Indent multi-line text
    def indent_text(text, spaces)
      return "" if text.nil?
      prefix = " " * spaces
      text.to_s.gsub("\r", "").lines.map { |line| "#{prefix}#{line}" }.join
    end

    def format_duration(seconds)
      return "0ms" unless seconds
      if seconds < 1
        "#{(seconds * 1000).round}ms"
      else
        "#{seconds.round(1)}s"
      end
    end
  end
end
