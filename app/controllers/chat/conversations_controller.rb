module Chat
  class ConversationsController < ApplicationController
    layout "chat"

    before_action :require_member
    before_action :set_conversation, only: [:show, :destroy]

    def index
      @conversations = current_user.chat_conversations.visible.recent.limit(20)
      if @conversations.empty?
        # Auto-create a conversation for first-time users
        @conversation = current_user.chat_conversations.create!
        redirect_to chat_conversation_path(@conversation)
        return
      end
      @conversation = @conversations.first
      @messages = @conversation.chat_messages.by_created
      @messages_json = messages_with_html(@messages)

      # Flag for lazy-loading greeting via JavaScript (skip for admins)
      @needs_greeting = !current_user.admin? && @messages.empty?

      # Detect orphaned user message (reload interrupted streaming before assistant reply saved)
      @needs_retry = !@needs_greeting && @messages.last&.user?
    end

    def show
      @conversations = current_user.chat_conversations.visible.recent.limit(20)
      @messages = @conversation.chat_messages.by_created
      @messages_json = messages_with_html(@messages)

      # Flag for lazy-loading greeting via JavaScript (skip for admins)
      @needs_greeting = !current_user.admin? && @messages.empty?

      # Detect orphaned user message (reload interrupted streaming before assistant reply saved)
      @needs_retry = !@needs_greeting && @messages.last&.user?

      respond_to do |format|
        format.html
        format.json do
          render json: {
            conversation: @conversation.as_json(only: [:id, :title, :updated_at, :message_count]),
            messages: @messages_json,
            needs_greeting: @needs_greeting,
            needs_retry: @needs_retry
          }
        end
      end
    end

    def create
      @conversation = current_user.chat_conversations.create!
      respond_to do |format|
        format.html { redirect_to chat_conversation_path(@conversation) }
        format.json do
          render json: {
            conversation: @conversation.as_json(only: [:id, :title, :updated_at, :message_count]),
            messages: [],
            needs_greeting: !current_user.admin?
          }
        end
      end
    end

    def destroy
      @conversation.soft_delete!
      respond_to do |format|
        format.html { redirect_to chat_conversations_path, notice: "Conversation deleted." }
        format.json { head :no_content }
      end
    end

    private

    def set_conversation
      # Users can only access their own non-deleted conversations
      @conversation = current_user.chat_conversations.visible.find(params[:id])
    end

    # Pre-render assistant messages server-side (cards, tweets, citations)
    def messages_with_html(messages)
      messages.map do |msg|
        json = msg.as_json(only: [:id, :role, :content, :created_at, :metadata, :cited_source_ids])
        if msg.assistant?
          json["html"] = render_to_string(partial: "chat/messages/message", locals: { message: msg }, formats: [:html])
        end
        json
      end
    end
  end
end
