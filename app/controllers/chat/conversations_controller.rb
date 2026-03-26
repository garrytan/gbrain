module Chat
  class ConversationsController < ApplicationController
    layout "chat"

    before_action :require_member
    before_action :set_conversation, only: [:show, :destroy, :update_metadata, :select_workshop_image]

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
      @reading_topics = build_reading_topics if @needs_greeting

      # Detect orphaned user message (reload interrupted streaming before assistant reply saved)
      @needs_retry = !@needs_greeting && @messages.last&.user?
    end

    def show
      @conversations = current_user.chat_conversations.visible.recent.limit(20)
      @messages = @conversation.chat_messages.by_created
      @messages_json = messages_with_html(@messages)

      # Flag for lazy-loading greeting via JavaScript (skip for admins)
      @needs_greeting = !current_user.admin? && @messages.empty?
      @reading_topics = build_reading_topics if @needs_greeting

      # Detect orphaned user message (reload interrupted streaming before assistant reply saved)
      @needs_retry = !@needs_greeting && @messages.last&.user?

      respond_to do |format|
        format.html
        format.json do
          json = {
            conversation: @conversation.as_json(only: [:id, :title, :updated_at, :message_count]),
            messages: @messages_json,
            needs_greeting: @needs_greeting,
            needs_retry: @needs_retry
          }
          # Include edit plan for Writer Chat conversations (namespaced or legacy format)
          json[:edit_plan] = @conversation.edit_plan if @conversation.edit_plan.present?
          # Include image workshop data for the right-pane Images tab
          json[:image_workshop] = @conversation.image_workshop if @conversation.image_workshop.present?
          render json: json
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

    def update_metadata
      metadata = @conversation.metadata || {}
      metadata["voice_override_id"] = params[:voice_override_id]
      metadata["context_override_id"] = params[:context_override_id]
      # Clean nil values
      metadata.delete("voice_override_id") if metadata["voice_override_id"].nil?
      metadata.delete("context_override_id") if metadata["context_override_id"].nil?
      @conversation.update!(metadata: metadata)
      head :ok
    end

    # Select an image from the workshop grid and set it as the post's featured image.
    # Updates both working_draft state AND the post's featured_content_media_id.
    def select_workshop_image
      return head(:forbidden) unless current_user.admin?

      media_id = params[:media_id].to_i
      index = params[:index].to_i

      draft = @conversation.working_draft || {}
      workshop = draft["image_workshop"]
      return head(:unprocessable_entity) unless workshop.present?

      # Validate the media_id is in the workshop set
      media_ids = (workshop["media_ids"] || []).compact
      unless media_ids.include?(media_id)
        return render json: { error: "Image not in workshop set" }, status: :unprocessable_entity
      end

      # Derive index from media_ids position (don't trust client-supplied index)
      raw_media_ids = workshop["media_ids"] || []
      derived_index = raw_media_ids.index(media_id)
      safe_index = derived_index ? derived_index + 1 : index

      # Update working_draft selection state
      workshop["selected_index"] = safe_index
      workshop["selected_media_id"] = media_id
      draft["image_workshop"] = workshop
      @conversation.update!(working_draft: draft)

      # Set the featured image on the post immediately (Writer Chat is always post-context)
      featured_set = false
      post = @conversation.post_context
      if post
        media = ContentMedia.find_by(id: media_id)
        if media
          post.update!(featured_content_media_id: media.id)
          featured_set = true
        end
      end

      # Derive index from media_ids position (don't trust client-supplied index)
      raw_media_ids = workshop["media_ids"] || []
      server_index = raw_media_ids.index(media_id)
      actual_index = server_index ? server_index + 1 : index

      render json: { selected_index: actual_index, selected_media_id: media_id, featured_set: featured_set }
    end

    private

    def set_conversation
      # Users can only access their own non-deleted conversations
      @conversation = current_user.chat_conversations.visible.find(params[:id])
    end

    # Top interest channels from reading history for topic chip reordering.
    # If this grows beyond ~10 lines, move to ChatContextBuilder.
    def build_reading_topics
      current_user.article_views
        .fully_read
        .where(visited_at: 30.days.ago..)
        .joins(post: { post_classifications: :channel })
        .where.not(channels: { channel_type: "system" })
        .group("channels.display_name")
        .order(Arel.sql("count(*) DESC"))
        .limit(3)
        .pluck("channels.display_name")
        .presence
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
