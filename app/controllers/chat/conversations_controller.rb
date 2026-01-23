module Chat
  class ConversationsController < ApplicationController
    layout "chat"

    before_action :set_conversation, only: [:show, :destroy]

    def index
      @conversations = current_user.chat_conversations.recent.limit(20)
      if @conversations.empty?
        # Auto-create a conversation for first-time users
        @conversation = current_user.chat_conversations.create!
        redirect_to chat_conversation_path(@conversation)
        return
      end
      @conversation = @conversations.first

      # Generate greeting if the selected conversation is empty
      if @conversation.chat_messages.empty?
        ChatResponderService.generate_greeting(conversation: @conversation)
      end

      @messages = @conversation.chat_messages.reload.by_created
    end

    def show
      @conversations = current_user.chat_conversations.recent.limit(20)
      @messages = @conversation.chat_messages.by_created

      # Auto-generate onboarding greeting for new empty conversations
      if @messages.empty?
        ChatResponderService.generate_greeting(conversation: @conversation)
        @messages = @conversation.chat_messages.reload.by_created
      end
    end

    def create
      @conversation = current_user.chat_conversations.create!
      redirect_to chat_conversation_path(@conversation)
    end

    def destroy
      @conversation.destroy
      redirect_to chat_conversations_path, notice: "Conversation deleted."
    end

    private

    def set_conversation
      @conversation = current_user.chat_conversations.find(params[:id])
    end
  end
end
