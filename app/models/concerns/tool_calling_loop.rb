# Generic tool-calling loop for LLM interactions that require multi-turn
# tool use. Extracted from ChatResponderService to be reusable across
# chat, email response generation, and other tool-using services.
#
#   TOOL-CALLING LOOP
#
#   ┌──────────────────────┐
#   │  iteration_start     │◄───────────────────────┐
#   └────────┬─────────────┘                        │
#            ▼                                      │
#   ┌──────────────────┐                            │
#   │  LLM call        │                            │
#   └────────┬─────────┘                            │
#            ▼                                      │
#   ┌──────────────────────┐                        │
#   │  iteration_end       │                        │
#   │  (has_tool_use: T/F) │                        │
#   └────────┬─────────────┘                        │
#            │                                      │
#      ┌─────▼──────┐    YES   ┌────────────┐      │
#      │ tool_use?  ├─────────►│ execute    │──────┘
#      └─────┬──────┘          │ tools      │
#            │ NO              │ (rescue    │
#            │                 │  errors →  │
#            │                 │  is_error) │
#            │                 └────────────┘
#            ▼
#   ┌──────────────────┐
#   │  return response │
#   └──────────────────┘
#
# Including class must implement:
#   - tool_classes       → Array of tool class constants (e.g., [ChatTools::SearchKnowledgeTool])
#   - loop_system_prompt → String (system prompt for the LLM)
#   - loop_llm_client    → LlmClient or AnthropicAdapter instance (responds to .chat)
#   - loop_user          → User (passed to tool constructors)
#
# Optional overrides:
#   - loop_max_iterations → Integer (default 5)
#   - loop_max_tokens     → Integer or nil (default nil = adapter default)
#
module ToolCallingLoop
  extend ActiveSupport::Concern

  # Run the tool-calling loop with the given messages.
  #
  # @param messages [Array<Hash>] Conversation messages in API format
  # @param stream [Boolean] Whether to stream the response
  # @param block [Proc] Optional callback for streaming/tool progress
  # @return [Hash] { content:, metadata:, tool_call_log: }
  def run_tool_loop(messages, stream: false, &block)
    iterations = 0
    max_iterations = loop_max_iterations
    current_messages = messages.dup
    initial_msg_count = current_messages.length
    final_response = nil
    accumulated_content = ""
    tool_call_log = []
    tool_defs = respond_to?(:loop_tool_definitions, true) ? loop_tool_definitions : tool_classes.map(&:to_tool_definition)
    @_document_context_map = {}  # title → context from document blocks (for citation resolution)

    loop do
      iterations += 1
      break if iterations > max_iterations

      block&.call({ type: :iteration_start, iteration: iterations })

      llm_kwargs = {
        messages: current_messages,
        system: loop_system_prompt,
        tools: tool_defs,
        max_tokens: loop_max_tokens,
        thinking: loop_thinking_config,
        output_config: loop_output_config
      }

      response = if stream && block_given?
        loop_llm_client.chat(**llm_kwargs, stream: true, &block)
      else
        loop_llm_client.chat(**llm_kwargs, stream: false)
      end

      block&.call({ type: :iteration_end, iteration: iterations, has_tool_use: response[:tool_use].present? })

      # Accumulate any text content from this response
      accumulated_content += response[:content] if response[:content].present?

      # Check if we need to handle tool calls
      if response[:tool_use].present?
        tool_results = execute_tool_calls(response[:tool_use], tool_call_log, &block)

        # Build assistant content: thinking blocks first, then text, then tool_use
        # Thinking blocks MUST be preserved and passed back for reasoning continuity
        assistant_content = []
        (response[:thinking_blocks] || []).each do |tb|
          assistant_content << tb
        end
        assistant_content << { type: "text", text: response[:content] } if response[:content].present?
        response[:tool_use].each do |tool|
          assistant_content << {
            type: "tool_use",
            id: tool[:id],
            name: tool[:name],
            input: tool[:input]
          }
        end

        current_messages << { role: "assistant", content: assistant_content }

        # Add tool results as user message with tool_result blocks
        # is_error: true tells the LLM the tool failed, so it can retry or pivot
        # Array results (e.g., document blocks for Citations API) pass through directly
        tool_result_content = tool_results.map do |result|
          raw = result[:result]

          # Capture title→context from document blocks so we can enrich citations later.
          # Anthropic's citation response includes document_title but NOT the context field.
          if raw.is_a?(Array)
            raw.each do |block|
              next unless block.is_a?(Hash) && block[:type] == "document" && block[:context].present?
              title = block[:title].to_s
              @_document_context_map[title] = block[:context] if title.present?
            end
          end

          entry = {
            type: "tool_result",
            tool_use_id: result[:id],
            content: raw.is_a?(Array) ? raw : raw.to_s
          }
          entry[:is_error] = true if result[:is_error]
          entry
        end

        # Prompt caching: mark only the LATEST tool result as a cache breakpoint.
        # Anthropic limits explicit breakpoints to 4 per request. We use 2
        # (system prompt + last tool definition), so we can afford 1 more here.
        # Only strip from messages added by THIS loop (index >= initial_msg_count)
        # to avoid mutating the caller's original message objects.
        current_messages.each_with_index do |msg, i|
          next if i < initial_msg_count
          next unless msg[:content].is_a?(Array)
          msg[:content].each { |block| block.delete(:cache_control) if block.is_a?(Hash) }
        end
        tool_result_content.last[:cache_control] = { type: "ephemeral" } if tool_result_content.any?

        current_messages << { role: "user", content: tool_result_content }

        # Short-circuit: terminal tools end the loop without another LLM round-trip.
        # Saves 1-3 seconds by skipping the "I've created the plan" follow-up response.
        # When the LLM calls a terminal tool with no preamble text, provide a brief
        # summary so the message saves with valid content (Content can't be blank).
        if tool_results.any? { |r| terminal_tool_name?(r[:name]) }
          content = accumulated_content.presence
          unless content
            terminal_name = tool_results.find { |r| terminal_tool_name?(r[:name]) }&.dig(:name)
            content = terminal_tool_summary(terminal_name)
          end
          final_response = { content: content, metadata: response[:metadata] || {} }
          @_terminal_short_circuit = true
          break
        end

        next
      end

      # No tool calls, we're done
      final_response = response
      break
    end

    # Handle empty or missing final response.
    # Skip this check for terminal tool short-circuits — the tool succeeded,
    # nil content is expected (LLM may call the tool with no preamble text).
    if !@_terminal_short_circuit && (final_response.nil? || final_response[:content].blank?)
      if accumulated_content.present?
        final_response = { content: accumulated_content, metadata: final_response&.dig(:metadata) || {} }
      else
        return {
          content: nil,
          metadata: { error: "empty_response", iterations: iterations },
          tool_call_log: tool_call_log
        }
      end
    end

    # Expose accumulated messages for post-loop nudge/retry patterns
    @_last_loop_messages = current_messages

    final_response.merge(
      tool_call_log: tool_call_log,
      document_context_map: @_document_context_map.presence,
      pending_tool_action_ids: @pending_tool_action_ids.presence
    )
  end

  private

  def execute_tool_calls(tool_uses, tool_call_log, &block)
    tool_uses = [tool_uses] unless tool_uses.is_a?(Array)

    tool_uses.map do |tool_use|
      tool_class = tool_classes.find { |t| t.name == tool_use[:name] }

      block&.call({ type: :tool_execute, name: tool_use[:name], input: tool_use[:input] })

      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      is_error = false
      error_class_name = nil
      result = if tool_class
        begin
          tool_instance = build_tool_instance(tool_class)
          # Pass a progress callback so long-running tools can emit updates
          if tool_instance.respond_to?(:on_progress=)
            tool_instance.on_progress = ->(message) {
              block&.call({ type: :tool_progress, name: tool_use[:name], message: message })
            }
          end
          raw_result = tool_instance.call(tool_use[:input] || {})

          # Confirmation-required tools return a PendingToolAction.
          # Store the action ID for the server-rendered confirmation card
          # and return the preview text to the LLM instead of executing the write.
          if raw_result.is_a?(PendingToolAction)
            block&.call({ type: :pending_action, name: tool_use[:name], action_id: raw_result.id })
            @pending_tool_action_ids ||= []
            @pending_tool_action_ids << raw_result.id
            raw_result.preview_data["summary"].to_s.presence || "Action proposed. Awaiting confirmation."
          else
            raw_result
          end
        rescue => e
          is_error = true
          error_class_name = e.class.name
          Rails.logger.warn("[ToolCallingLoop] Tool #{tool_use[:name]} raised #{e.class}: #{e.message}")
          Sentry.capture_exception(e, level: :warning, extra: { tool: tool_use[:name], input: tool_use[:input], user_id: loop_user&.id }) if defined?(Sentry)
          block&.call({ type: :tool_error, name: tool_use[:name], error_class: error_class_name, error_message: e.message })
          "Tool error (#{e.class}): #{e.message}"
        end
      else
        "Unknown tool: #{tool_use[:name]}"
      end
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      log_entry = {
        name: tool_use[:name],
        input: tool_use[:input],
        duration_ms: duration_ms,
        result_length: result.is_a?(Array) ? result.to_json.bytesize : result.to_s.length,
        result_count: result.is_a?(Array) ? result.length : (m = result.to_s.match(/Found (\d+) source/)) ? m[1].to_i : nil
      }
      log_entry[:error] = true if is_error
      log_entry[:error_class] = error_class_name if is_error
      tool_call_log << log_entry

      block&.call({ type: :tool_result, name: tool_use[:name], input: tool_use[:input], result: result, duration_ms: duration_ms })

      entry = { id: tool_use[:id], name: tool_use[:name], result: result }
      entry[:is_error] = true if is_error
      entry
    end
  end

  # Default implementations — override in including class as needed

  # Template method: construct a tool instance. Override in including class
  # to pass additional context (e.g., PostWriterTools need `post:`).
  def build_tool_instance(tool_class)
    kwargs = { user: loop_user }
    # Pass conversation if the tool accepts it (ChatTools::BaseTool does; test stubs may not)
    if tool_class.instance_method(:initialize).parameters.any? { |type, name| name == :conversation }
      kwargs[:conversation] = respond_to?(:loop_conversation, true) ? loop_conversation : nil
    end
    tool_class.new(**kwargs)
  end

  def loop_max_iterations
    5
  end

  def loop_max_tokens
    nil
  end

  def loop_thinking_config
    nil
  end

  def loop_output_config
    nil
  end

  # Check if a tool name corresponds to a terminal tool class.
  # Terminal tools end the loop without another LLM round-trip.
  def terminal_tool_name?(name)
    tool_class = tool_classes.find { |t| t.name == name }
    tool_class&.respond_to?(:terminal?) && tool_class.terminal?
  end

  # Brief summary for terminal tools when the LLM emits no preamble text.
  # Used as message content so the save doesn't fail validation.
  def terminal_tool_summary(name)
    case name
    when "create_edit_plan" then "I've created an edit plan based on your request."
    when "run_fact_check" then "I've completed the fact check."
    else "Done."
    end
  end
end
