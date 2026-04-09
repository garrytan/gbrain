module Newsrooms
  module Posts
    class WriterChatsController < Newsrooms::BaseController
      include GenerationStalenessDetector
      include Concerns::StaleJobDetection

      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def show
        unless @post.structured_content.present?
          redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Post has no content yet — generate first."
          return
        end

        clear_stale_async_job!(@post)

        @conversation = ChatConversation.find_or_create_by!(
          user: current_user,
          context_type: "Post",
          context_id: @post.id
        )

        @messages = @conversation.chat_messages.order(created_at: :asc).last(50)
        @messages_json = @messages.map do |msg|
          json = msg.as_json(only: %i[id role content created_at metadata])
          if msg.assistant?
            json["html"] = begin
              render_to_string(partial: "chat/messages/message", locals: { message: msg }, formats: [:html])
            rescue => e
              Rails.logger.warn("[WriterChat] Failed to render message ##{msg.id}: #{e.message}")
              nil
            end
          end
          json
        end

        raw_body = @post.structured_content&.dig("body") || ""
        rendered_body = helpers.markdown_with_embeds(raw_body, post: @post)

        @post_context = {
          id: @post.id,
          title: @post.title,
          subtitle: @post.subtitle,
          tldr: @post.tldr,
          body: raw_body,
          body_html: rendered_body,
          generation_status: @post.generation_status,
          generated_at: @post.generated_at&.iso8601,
          generation_tier: @post.generation_tier,
          outline: @post.outline,
          research_briefing: @post.research_briefing,
          research_context: {
            key_facts: (@post.research_context&.dig("key_facts") || []).first(15)
          },
          sources: @post.content_bundle&.content_bundle_items&.includes(:content_source)&.map { |i|
            { title: i.content_source.title, url: i.content_source.source_url }
          } || [],
          working_draft: @conversation.working_draft
        }

        render "admin/posts/writer_chat", layout: false
      end

      def create
        conversation = ChatConversation.find_by!(
          user: current_user,
          context_type: "Post",
          context_id: @post.id
        )

        plan = conversation.working_draft
        unless plan.present?
          render json: { error: "No edit plan found. Chat with the writer agent first." }, status: :unprocessable_entity
          return
        end

        if @post.content_locked?
          render json: { error: "Post is already being processed." }, status: :conflict
          return
        end

        PostVersion.snapshot!(@post, trigger: "writer_chat") if @post.generated_at.present?

        @post.update!(
          generation_status: :generating,
          async_job_type: "writer_edit",
          async_job_started_at: Time.current
        )

        PostWriterJob.perform_later(
          @post.id,
          plan.to_json,
          conversation_id: conversation.id
        )

        respond_to do |format|
          format.json { render json: { status: "executing", edits: plan["edits"]&.length || 0 } }
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Writer edits started — #{plan["edits"]&.length || 0} changes queued." }
        end
      end
    end
  end
end
