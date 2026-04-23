module Newsrooms
  module Posts
    class WriterChatsController < Newsrooms::BaseController
      include GenerationStalenessDetector
      include PostStaleJobDetection

      permit roles: [:author, :editor, :admin]
      before_action :set_post
      before_action -> { clear_stale_async_job!(@post) }
      before_action :set_conversation

      # Standalone full-page Writer Chat (mobile / focused writing).
      # Renders the shared ERB panel inside the newsroom layout.
      def show; end

      # Persist the user's ChatMessage, enqueue ChatResponderJob, and respond
      # with a turbo_stream that appends the new message to the chat panel
      # immediately — no redirect (would reset scroll) and no wait for the
      # debounced broadcast_refresh (adds ~300ms of latency). The assistant
      # reply arrives later via broadcast_refresh_later_to from the job.
      def create
        content = params[:content].to_s.strip
        if content.blank?
          head :no_content
          return
        end

        user_message = @conversation.add_user_message(content)
        ChatResponderJob.perform_later(
          conversation_id: @conversation.id,
          user_message_id: user_message.id,
        )

        render turbo_stream: [
          turbo_stream.append(
            "writer-chat-messages",
            partial: "newsrooms/writer_chat/message",
            locals: { message: user_message, post: @post },
          ),
          turbo_stream.append(
            "writer-chat-messages",
            partial: "newsrooms/writer_chat/pending",
          ),
        ]
      end

      # Archive the current conversation. The next GET will find_or_create a
      # fresh one via set_conversation. Used as the "start over" affordance in
      # the chat panel. Redirects here because the user clicked a confirmation
      # button and expects a navigation.
      def destroy
        @conversation.soft_delete!
        @post.broadcast_refresh_later_to(@post, :editor)
        redirect_to return_path, status: :see_other
      end

      private

      def set_conversation
        @conversation = ChatConversation.visible.find_or_create_by!(
          user: current_user,
          context_type: "Post",
          context_id: @post.id,
        )
      end

      def return_path
        referer = request.referer
        if referer.present?
          begin
            uri = URI.parse(referer)
            return uri.path if uri.host == request.host || uri.host.nil?
          rescue URI::InvalidURIError
          end
        end
        edit_newsrooms_post_path(@newsroom, @post)
      end
    end
  end
end
