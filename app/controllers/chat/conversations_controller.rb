module Chat
  class ConversationsController < ApplicationController
    layout "chat"

    before_action :require_verified_member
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

      # Flag for lazy-loading greeting via JavaScript (skip for admins)
      @needs_greeting = !current_user.admin? && @messages.empty?
    end

    def show
      @conversations = current_user.chat_conversations.visible.recent.limit(20)
      @messages = @conversation.chat_messages.by_created

      # Flag for lazy-loading greeting via JavaScript (skip for admins)
      @needs_greeting = !current_user.admin? && @messages.empty?
    end

    def create
      @conversation = current_user.chat_conversations.create!
      redirect_to chat_conversation_path(@conversation)
    end

    def destroy
      @conversation.soft_delete!
      redirect_to chat_conversations_path, notice: "Conversation deleted."
    end

    private

    def set_conversation
      # Users can only access their own non-deleted conversations
      @conversation = current_user.chat_conversations.visible.find(params[:id])
    end
  end
end
