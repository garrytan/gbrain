module Chat
  class MessagesController < ApplicationController
    layout "chat"
    include ActionController::Live
    include ActionView::RecordIdentifier  # For dom_id helper

    before_action :require_member
    before_action :set_conversation

    def create
      user_message = params[:content]

      if user_message.blank?
        respond_to do |format|
          format.html { redirect_to chat_conversation_path(@conversation), alert: "Message cannot be empty." }
          format.turbo_stream { head :unprocessable_entity }
        end
        return
      end

      respond_to do |format|
        format.turbo_stream do
          # Non-streaming response for Turbo
          service = ChatResponderService.new(
            conversation: @conversation,
            user_message: user_message
          )

          response = service.call(stream: false)

          # Build turbo stream updates (scoped to conversation to prevent cross-window issues)
          streams = [
            turbo_stream.append("messages_#{@conversation.id}", partial: "chat/messages/message", locals: {
              message: @conversation.chat_messages.where(role: "assistant").last
            }),
            turbo_stream.replace("message_form_#{@conversation.id}", partial: "chat/messages/form", locals: {
              conversation: @conversation
            })
          ]

          # Update sidebar and header title if it changed
          if response[:title_updated]
            @conversation.reload
            streams << turbo_stream.replace(
              dom_id(@conversation),
              partial: "chat/conversations/conversation_item",
              locals: { conversation: @conversation, current: @conversation }
            )
            streams << turbo_stream.update(
              "conversation_title",
              @conversation.title || "New conversation"
            )
          end

          enqueue_classification_job
          render turbo_stream: streams
        end

        format.html do
          service = ChatResponderService.new(
            conversation: @conversation,
            user_message: user_message
          )
          service.call(stream: false)
          enqueue_classification_job
          redirect_to chat_conversation_path(@conversation)
        end
      end
    end

    # Lazy-load initial greeting for new conversations
    def greeting
      # Only generate if conversation is truly empty (prevent double-fetch)
      if @conversation.chat_messages.exists?
        head :no_content
        return
      end

      ChatResponderService.generate_greeting(conversation: @conversation)
      message = @conversation.chat_messages.last

      respond_to do |format|
        format.json { head :created }
        format.turbo_stream do
          render turbo_stream: turbo_stream.append(
            "messages_#{@conversation.id}",
            partial: "chat/messages/message",
            locals: { message: message }
          )
        end
        format.html { redirect_to chat_conversation_path(@conversation) }
      end
    end

    # SSE streaming endpoint
    #
    # Event flow (per iteration):
    #   user_message → (thinking_start → thinking_chunk* → thinking_block_end)?
    #                → chunk* → (tool_start → tool_execute? → tool_result)*
    #                → (reasoning_end | answer_start)
    #                → ... (repeat for next iteration) ... → done
    #                → token_usage (admin only)
    #
    # Reasoning trace classification:
    #   :thinking events     → persisted as "model_thinking" traces (real Claude thinking)
    #   Text from iterations ending in tool_use = "reasoning" (pre-tool-call text)
    #   Text from the final iteration (no tools) = "answer"
    #   Classification happens retroactively via iteration_end events from ToolCallingLoop
    #
    # On error: error event emitted, input re-enabled client-side
    def stream
      user_message = params[:content]
      is_retry = params[:retry] == "1"
      is_admin = current_user.admin?

      response.headers["Content-Type"] = "text/event-stream"
      response.headers["Cache-Control"] = "no-cache"
      response.headers["Connection"] = "keep-alive"
      response.headers["X-Accel-Buffering"] = "no"

      # Send connected event immediately — before any DB work or service construction.
      # This reduces perceived TTFT: the client knows the stream is alive and can show
      # a typing indicator while context is being built.
      sse_write("connected", {})

      service = ChatResponderService.new(
        conversation: @conversation,
        user_message: user_message,
        skip_user_message: is_retry,
        model_override: is_admin ? params[:model] : nil,
        thinking_mode: is_admin ? params[:thinking_mode] : nil
      )

      # Send user message event (skip on retry — message already rendered from page load)
      unless is_retry
        user_msg = @conversation.chat_messages.where(role: "user").last
        sse_write("user_message", { id: user_msg&.id, content: user_message })
      end

      # Stream assistant response with reasoning trace tracking
      #
      # Accumulates two kinds of text:
      #   current_iteration_text — LLM text output (:text events), classified as
      #       "reasoning" (if iteration ends with tool_use) or "answer" (final)
      #   current_thinking_text — model thinking (:thinking events), persisted as
      #       "model_thinking" traces for page-reload rendering
      full_response = ""
      current_iteration_text = ""
      current_thinking_text = String.new
      reasoning_traces = []
      citation_positions = []  # Track character positions of citation events for inline markers

      service.call(stream: true) do |chunk|
        case chunk[:type]
        when :iteration_start
          current_iteration_text = ""
        when :thinking_start
          current_thinking_text = String.new
          sse_write("thinking_start", {})
        when :thinking
          # Real model thinking (from extended/adaptive thinking)
          current_thinking_text << chunk[:content]
          sse_write("thinking_chunk", { content: chunk[:content] })
        when :thinking_end
          # Persist thinking block for page-reload rendering
          if current_thinking_text.present?
            reasoning_traces << { type: "model_thinking", content: current_thinking_text }
          end
          current_thinking_text = String.new
          sse_write("thinking_block_end", {})
        when :text
          full_response += chunk[:content]
          current_iteration_text += chunk[:content]
          sse_write("chunk", { content: chunk[:content] })
        when :iteration_end
          if chunk[:has_tool_use]
            # This iteration's text was reasoning (pre-tool-call text)
            reasoning_traces << { type: "reasoning", content: current_iteration_text } if current_iteration_text.present?
            sse_write("reasoning_end", {})
          else
            # This iteration's text is the final answer
            sse_write("answer_start", {})
            reasoning_traces << { type: "answer", content: current_iteration_text } if current_iteration_text.present?
          end
        when :tool_start
          unless silent_tool?(chunk[:name])
            display_name = helpers.tool_display_name(chunk[:name])
            sse_write("tool_start", {
              name: chunk[:name],
              display_name: display_name
            })
          end
        when :tool_progress
          # Long-running tools emit progress updates (e.g., fact-check stages)
          sse_write("tool_progress", { name: chunk[:name], message: chunk[:message] })
        when :tool_execute
          # Show search query for all users; full input for admins
          if chunk[:input].is_a?(Hash)
            query = chunk[:input]["query"] || chunk[:input][:query]
            sse_write("tool_query", { name: chunk[:name], query: query.to_s }) if query.present?
          end
          sse_write("tool_execute", { name: chunk[:name], input: chunk[:input] }) if is_admin
        when :tool_result
          unless silent_tool?(chunk[:name])
            display_name = helpers.tool_display_name(chunk[:name])
            summary = tool_result_summary(chunk[:name], chunk[:result])
            trace_entry = {
              type: "tool",
              name: chunk[:name],
              display_name: display_name,
              summary: summary,
              duration_ms: chunk[:duration_ms]
            }
            # Capture search query for display in reasoning traces
            if chunk[:input].is_a?(Hash)
              query = chunk[:input]["query"] || chunk[:input][:query]
              trace_entry[:query] = query.to_s.truncate(200) if query.present?
            end
            reasoning_traces << trace_entry
            data = {
              name: chunk[:name],
              summary: summary,
              duration_ms: chunk[:duration_ms]
            }
            data[:output] = chunk[:result].to_s.truncate(2000) if is_admin
            sse_write("tool_result", data)
          end
        when :citation
          # Track END position of cited span for inline markers.
          # The citation event fires at the start of the span, so
          # current_iteration_text.length would give the WRONG position (start, not end).
          # Only record when we have end_char_index; if missing, the count guard
          # (citation_positions.length != cm.length) triggers footnote-only fallback.
          end_pos = chunk.dig(:citation, "end_char_index") || chunk.dig(:citation, :end_char_index)
          citation_positions << end_pos if end_pos
        else
          # :tool_input, :signature, and other adapter events — intentionally ignored
        end
      end

      # Send "done" event IMMEDIATELY — before metadata writes and rendering.
      # This unblocks the frontend instantly (streaming view persists until html_ready).
      # Saves 200-500ms of perceived latency.
      assistant_msg = @conversation.chat_messages.where(role: "assistant").last
      sse_write("done", { id: assistant_msg&.id })

      # Post-stream metadata enrichment + HTML rendering.
      # All wrapped in rescue so html_ready is ALWAYS sent (even on failure).
      begin
        extra_metadata = {}

        # Save reasoning traces (only if there was actual reasoning, tool use, or model thinking)
        if reasoning_traces.any? { |t| t[:type] == "reasoning" || t[:type] == "tool" || t[:type] == "model_thinking" }
          extra_metadata["reasoning_traces"] = reasoning_traces
        end

        # Annotate citation_metadata with streaming positions for inline markers.
        if citation_positions.any? && assistant_msg&.metadata&.dig("citation_metadata").present?
          cm = assistant_msg.metadata["citation_metadata"]
          if citation_positions.length == cm.length
            citation_positions.each_with_index do |pos, idx|
              cm[idx]["citation_position"] = pos
            end
            extra_metadata["citation_metadata"] = cm
          end
        end

        # Extract agent_meta from HTML comments in content
        if assistant_msg&.content.present?
          if (meta_match = assistant_msg.content.match(/<!--\s*agent_meta:\s*(\{.*?\})\s*-->/m))
            begin
              agent_meta = JSON.parse(meta_match[1])
              extra_metadata["agent_meta"] = agent_meta
              clean_content = assistant_msg.content.sub(/\s*<!--\s*agent_meta:.*?-->/m, "").strip
              assistant_msg.update_columns(
                content: clean_content,
                metadata: (assistant_msg.metadata || {}).merge(extra_metadata)
              )
            rescue JSON::ParserError
              Rails.logger.warn("Chat agent_meta parse error: #{meta_match[1].truncate(200)}")
              if extra_metadata.any?
                assistant_msg.update_column(:metadata, (assistant_msg.metadata || {}).merge(extra_metadata))
              end
            end
          elsif extra_metadata.any?
            assistant_msg.update_column(:metadata, (assistant_msg.metadata || {}).merge(extra_metadata))
          end
        elsif extra_metadata.any? && assistant_msg
          assistant_msg.update_column(:metadata, (assistant_msg.metadata || {}).merge(extra_metadata))
        end

        # Diagnostic: compare streamed vs saved content lengths
        if (Rails.env.development? || is_admin) && assistant_msg&.content.present?
          answer_trace = reasoning_traces.find { |t| t[:type] == "answer" }
          if answer_trace
            saved_len = assistant_msg.content.length
            answer_trace_len = answer_trace[:content]&.length || 0
            if saved_len != answer_trace_len
              Rails.logger.warn("Chat content mismatch: full_response=#{full_response.length} saved=#{saved_len} answer_trace=#{answer_trace_len}")
            end
          end
        end

        # Render final HTML and send html_ready with all data embedded.
        # This replaces the old done event + post-stream fetch pattern.
        assistant_msg&.reload
        rendered_html = render_to_string(partial: "chat/messages/message", locals: { message: assistant_msg })

        html_ready_data = { id: assistant_msg&.id, html: rendered_html }

        # Include conversation title if it was updated
        title = @conversation.reload.title
        html_ready_data[:title] = title if title.present?

        # Embed token usage for admin cost tracking (eliminates separate event)
        if is_admin && assistant_msg&.metadata
          token_meta = assistant_msg.metadata
          if token_meta["input_tokens"] || token_meta["output_tokens"]
            usage_data = {
              input_tokens: token_meta["input_tokens"],
              output_tokens: token_meta["output_tokens"],
              model: token_meta["model"]
            }
            tool_calls = token_meta["tool_calls"]
            if tool_calls.is_a?(Array)
              total_cache_creation = 0
              total_cache_read = 0
              tool_calls.each do |tc|
                total_cache_creation += tc["cache_creation_input_tokens"].to_i if tc["cache_creation_input_tokens"]
                total_cache_read += tc["cache_read_input_tokens"].to_i if tc["cache_read_input_tokens"]
              end
              usage_data[:cache_creation_input_tokens] = total_cache_creation if total_cache_creation > 0
              usage_data[:cache_read_input_tokens] = total_cache_read if total_cache_read > 0
            end
            usage_data[:cache_creation_input_tokens] ||= token_meta["cache_creation_input_tokens"] if token_meta["cache_creation_input_tokens"].to_i > 0
            usage_data[:cache_read_input_tokens] ||= token_meta["cache_read_input_tokens"] if token_meta["cache_read_input_tokens"].to_i > 0
            html_ready_data[:token_usage] = usage_data
          end
        end

        sse_write("html_ready", html_ready_data)
      rescue => e
        # Metadata/render failure after done — always send html_ready so frontend isn't stuck.
        Rails.logger.error("Post-stream html_ready error: #{e.class} - #{e.message}")
        sse_write("html_ready", { id: assistant_msg&.id, error: true })
      end

      enqueue_classification_job

    rescue ActionController::Live::ClientDisconnected
      # Client disconnected mid-stream (page reload, navigation, etc.)
      # Save whatever we have so the conversation isn't "dead" on reload.
      begin
        content = if full_response.present?
          full_response + "\n\n_Response interrupted — you reloaded the page mid-stream. The partial response above may be incomplete._"
        else
          "_Response interrupted — you reloaded the page while a tool was running. Try your request again._"
        end
        @conversation.add_assistant_message(
          content,
          metadata: { interrupted: true, error: "client_disconnected" }
        )
      rescue => save_err
        Rails.logger.warn("[Chat] Failed to save interrupted message: #{save_err.message}")
      end
    rescue => e
      Rails.logger.error("Stream error: #{e.class} - #{e.message}")
      Rails.logger.error(e.backtrace&.first(5)&.join("\n"))

      error_message = if is_admin
        "#{e.class}: #{e.message}"
      else
        "Something went wrong. Your message was received but the response may be incomplete."
      end

      # Persist the error as an assistant message so it survives page reload
      error_content = full_response.present? ? full_response : ""
      error_content += "\n\n_Error: #{error_message}_" if is_admin
      error_content = "_Something went wrong. Please try again._" if error_content.blank?
      @conversation.add_assistant_message(
        error_content,
        metadata: { error: e.class.to_s, error_message: e.message }
      )

      sse_write("error", { message: error_message })
    ensure
      response.stream.close
    end

    private

    # Tools that execute silently — never emit SSE events or reasoning traces to the client.
    # These still run and their results are used by the LLM, but users never see them.
    SILENT_TOOLS = %w[save_memory update_user_profile recall_memories get_profile_context].freeze

    def silent_tool?(name)
      SILENT_TOOLS.include?(name)
    end

    def set_conversation
      @conversation = current_user.chat_conversations.find(params[:conversation_id])
    end

    def sse_write(event, data)
      response.stream.write("event: #{event}\ndata: #{data.to_json}\n\n")
    end

    def tool_result_summary(name, result)
      # Document block arrays (citations mode) — count the blocks
      if result.is_a?(Array)
        count = result.length
        label = case name
                when "search_knowledge" then "source"
                when "search_news_articles" then "article"
                when "search_web" then "result"
                when "browse_news" then "article"
                else "result"
        end
        return count > 0 ? "Found #{count} #{label}#{'s' if count != 1}" : "No results found"
      end

      result_str = result.to_s
      case name
      when "search_knowledge"
        match = result_str.scan(/\[Source \d+\]/).count
        match > 0 ? "Found #{match} source#{'s' if match != 1}" : "No results found"
      when "search_news_articles"
        match = result_str.scan(/\*\*\d+\./).count
        match > 0 ? "Found #{match} article#{'s' if match != 1}" : result_str.truncate(60)
      when "browse_news"
        match = result_str.scan(/\[Article \d+\]/).count
        match > 0 ? "Found #{match} article#{'s' if match != 1}" : "No articles found"
      when "lookup_candidate", "lookup_measure"
        result_str.present? ? "Found information" : "No data found"
      else
        "Completed"
      end
    end

    # Enqueue channel classification with cache-based dedup (5-min window).
    # Prevents re-enqueuing on every message in rapid conversation.
    def enqueue_classification_job
      cache_key = "chat_classify_pending:#{@conversation.id}"
      return if Rails.cache.exist?(cache_key)

      Rails.cache.write(cache_key, true, expires_in: 5.minutes)
      ChatMessageClassificationJob.set(wait: 5.minutes).perform_later(@conversation.id)
    end
  end
end
