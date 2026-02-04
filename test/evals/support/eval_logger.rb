# frozen_string_literal: true

# EvalLogger provides visual logging for LLM calls during eval tests
# Use this when EVAL_VERBOSE=1 to see full inputs and outputs
#
# Format follows the visual log standard:
# - Double-line separators (═══) for major tasks
# - Single-line separators (───) for sections
# - Timestamps with milliseconds
# - Status symbols: ▶ start, ✓ success, ✗ failure
module EvalLogger
  DOUBLE_LINE = "═" * 70
  SINGLE_LINE = "─" * 70

  class << self
    def enabled?
      ENV["EVAL_VERBOSE"] == "1"
    end

    def timestamp
      Time.current.strftime("[%H:%M:%S.%L]")
    end

    # Log the start of an LLM call
    def llm_start(service_name, phase: nil)
      return unless enabled?

      phase_str = phase ? " (#{phase})" : ""
      puts ""
      puts DOUBLE_LINE
      puts "▶ LLM CALL: #{service_name}#{phase_str}"
      puts SINGLE_LINE
      $stdout.flush
    end

    # Log the input to an LLM call
    def llm_input(system: nil, messages: nil, tools: nil, tool_choice: nil)
      return unless enabled?

      puts "INPUT:"

      if system.present?
        puts "  System: #{truncate_for_log(system, 500)}"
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
                puts "  #{role.to_s.capitalize} [#{i}]: #{truncate_for_log(text, 1000)}"
              when "tool_use"
                name = part[:name] || part["name"]
                input = part[:input] || part["input"]
                puts "  #{role.to_s.capitalize} [#{i}]: Tool call: #{name}"
                puts "    Input: #{truncate_for_log(input.to_json, 500)}"
              when "tool_result"
                tool_id = part[:tool_use_id] || part["tool_use_id"]
                result = part[:content] || part["content"]
                puts "  #{role.to_s.capitalize} [#{i}]: Tool result for #{tool_id}"
                puts "    Result: #{truncate_for_log(result.to_s, 500)}"
              end
            end
          else
            puts "  #{role.to_s.capitalize} [#{i}]: #{truncate_for_log(content.to_s, 1000)}"
          end
        end
      end

      if tools.present?
        # Handle both array of tool hashes and array of tool names (strings)
        tool_names = tools.map { |t| t.is_a?(Hash) ? (t[:name] || t["name"]) : t.to_s }.join(", ")
        puts "  Tools: #{tool_names}"
      end

      if tool_choice.present?
        puts "  Tool choice: #{tool_choice.inspect}"
      end

      puts SINGLE_LINE
      $stdout.flush
    end

    # Log the output from an LLM call
    def llm_output(response, duration_ms: nil)
      return unless enabled?

      puts "OUTPUT:"

      if response[:content].present?
        puts "  Content: #{truncate_for_log(response[:content], 1000)}"
      end

      if response[:tool_use].present?
        response[:tool_use].each do |tool|
          name = tool[:name] || tool["name"]
          input = tool[:input] || tool["input"]
          puts "  Tool: #{name}"
          puts "    Input: #{truncate_for_log(input.to_json, 2000)}"
        end
      end

      if response[:usage].present?
        input_tokens = response[:usage][:input_tokens] || response[:usage]["input_tokens"]
        output_tokens = response[:usage][:output_tokens] || response[:usage]["output_tokens"]
        puts "  Tokens: #{input_tokens} in / #{output_tokens} out"
      end

      $stdout.flush
    end

    # Log the completion of an LLM call
    def llm_complete(service_name, duration_s: nil, tokens: nil, success: true)
      return unless enabled?

      status = success ? "✓" : "✗"
      status_word = success ? "COMPLETE" : "FAILED"

      stats = []
      stats << "tokens=#{tokens}" if tokens
      stats << "(#{format_duration(duration_s)})" if duration_s

      puts DOUBLE_LINE
      puts "#{status} LLM #{status_word}: #{service_name}#{stats.any? ? "  " + stats.join(" ") : ""}"
      puts ""
      $stdout.flush
    end

    # Log a task start (non-LLM)
    def task_start(name)
      return unless enabled?

      puts ""
      puts DOUBLE_LINE
      puts "▶ TASK START: #{name}"
      puts SINGLE_LINE
      $stdout.flush
    end

    # Log a task completion
    def task_complete(name, duration_s: nil, stats: {}, success: true)
      return unless enabled?

      status = success ? "✓" : "✗"
      status_word = success ? "COMPLETE" : "FAILED"

      stat_strs = stats.map { |k, v| "#{k}=#{v}" }
      stat_strs << "(#{format_duration(duration_s)})" if duration_s

      puts DOUBLE_LINE
      puts "#{status} TASK #{status_word}: #{name}#{stat_strs.any? ? "  " + stat_strs.join(" ") : ""}"
      puts ""
      $stdout.flush
    end

    # Log a step within a task
    def step(message, **metadata)
      return unless enabled?

      meta_str = metadata.map { |k, v| "#{k}=#{v}" }.join(" ")
      meta_str = "  #{meta_str}" if meta_str.present?

      puts "#{timestamp}   → #{message}#{meta_str}"
      $stdout.flush
    end

    # Log an error
    def error(message, exception: nil)
      return unless enabled?

      puts "#{timestamp}   ✗ ERROR: #{message}"
      if exception
        puts "    #{exception.class}: #{exception.message}"
        puts "    #{exception.backtrace.first(3).join("\n    ")}"
      end
      $stdout.flush
    end

    private

    def truncate_for_log(text, max_length)
      return "(nil)" if text.nil?
      text = text.to_s
      if text.length > max_length
        "#{text[0...max_length]}... (#{text.length} chars total)"
      else
        text.gsub("\n", "\\n").gsub("\r", "")
      end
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
