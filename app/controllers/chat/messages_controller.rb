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

          render turbo_stream: streams
        end

        format.html do
          service = ChatResponderService.new(
            conversation: @conversation,
            user_message: user_message
          )
          service.call(stream: false)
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
    # Event flow:
    #   user_message → chunk* → (tool_start → tool_execute? → tool_result)* → done
    #   On error: error event emitted, input re-enabled client-side
    def stream
      user_message = params[:content]
      is_admin = current_user.admin?

      response.headers["Content-Type"] = "text/event-stream"
      response.headers["Cache-Control"] = "no-cache"
      response.headers["Connection"] = "keep-alive"
      response.headers["X-Accel-Buffering"] = "no"

      service = ChatResponderService.new(
        conversation: @conversation,
        user_message: user_message
      )

      # Send user message event
      user_msg = @conversation.chat_messages.where(role: "user").last
      sse_write("user_message", { id: user_msg&.id, content: user_message })

      # Stream assistant response with tiered tool visibility
      full_response = ""
      service.call(stream: true) do |chunk|
        case chunk[:type]
        when :text
          full_response += chunk[:content]
          sse_write("chunk", { content: chunk[:content] })
        when :tool_start
          sse_write("tool_start", {
            name: chunk[:name],
            display_name: helpers.tool_display_name(chunk[:name])
          })
        when :tool_execute
          # Admin-only: show tool inputs for debugging
          sse_write("tool_execute", { name: chunk[:name], input: chunk[:input] }) if is_admin
        when :tool_result
          data = {
            name: chunk[:name],
            summary: tool_result_summary(chunk[:name], chunk[:result]),
            duration_ms: chunk[:duration_ms]
          }
          data[:output] = chunk[:result].to_s.truncate(2000) if is_admin
          sse_write("tool_result", data)
        else
          # :tool_input and other adapter events — intentionally ignored
        end
      end

      # Send rendered HTML for citations/embeds (replace streaming content)
      assistant_msg = @conversation.chat_messages.where(role: "assistant").last
      rendered_html = render_to_string(partial: "chat/messages/message", locals: { message: assistant_msg })
      sse_write("done", { id: assistant_msg&.id, html: rendered_html })

    rescue ActionController::Live::ClientDisconnected
      # Client disconnected, cleanup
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

    def set_conversation
      @conversation = current_user.chat_conversations.find(params[:conversation_id])
    end

    def sse_write(event, data)
      response.stream.write("event: #{event}\n")
      response.stream.write("data: #{data.to_json}\n\n")
    end

    def tool_result_summary(name, result)
      result_str = result.to_s
      case name
      when "search_knowledge"
        match = result_str.scan(/\[Source \d+\]/).count
        match > 0 ? "Found #{match} source#{'s' if match != 1}" : "No results found"
      when "browse_news"
        match = result_str.scan(/\[Article \d+\]/).count
        match > 0 ? "Found #{match} article#{'s' if match != 1}" : "No articles found"
      when "lookup_candidate", "lookup_measure"
        result_str.present? ? "Found information" : "No data found"
      else
        "Completed"
      end
    end
  end
end
