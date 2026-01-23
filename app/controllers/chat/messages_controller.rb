module Chat
  class MessagesController < ApplicationController
    layout "chat"
    include ActionController::Live
    include ActionView::RecordIdentifier  # For dom_id helper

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
    def stream
      user_message = params[:content]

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

      # Stream assistant response
      full_response = ""
      service.call(stream: true) do |chunk|
        case chunk[:type]
        when :text
          full_response += chunk[:content]
          sse_write("chunk", { content: chunk[:content] })
        when :tool_start
          sse_write("tool_start", { name: chunk[:name] })
        end
      end

      # Send completion event
      assistant_msg = @conversation.chat_messages.where(role: "assistant").last
      sse_write("done", { id: assistant_msg&.id, content: full_response })

    rescue ActionController::Live::ClientDisconnected
      # Client disconnected, cleanup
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
  end
end
