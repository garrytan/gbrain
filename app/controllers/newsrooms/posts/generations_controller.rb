module Newsrooms
  module Posts
    class GenerationsController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]

      def new
        @writing_voices = WritingVoice.all
        @writing_contexts = WritingContext.all
      end

      def create
        outline_only = params[:outline_only] == "1"
        skip_discovery = params[:skip_discovery] == "1"
        tier = params[:tier].presence || "quick"
        voice = WritingVoice.find_by(id: params[:writing_voice_id]) if params[:writing_voice_id].present?
        writing_context = WritingContext.find_by(id: params[:writing_context_id]) if params[:writing_context_id].present?

        post = PostCreationService.new(
          prompt: params[:prompt].to_s, author: current_user, newsroom: Current.newsroom,
          outline_only: outline_only, writing_voice: voice, writing_context: writing_context,
          tier: tier, skip_discovery: skip_discovery
        ).create!

        respond_to do |format|
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, post), notice: "Generation started — you'll see progress below." }
          format.json { render json: { post_id: post.id, edit_url: edit_newsrooms_post_url(@newsroom, post), title: post.title || "Untitled" } }
        end
      rescue ArgumentError => e
        respond_to do |format|
          format.html { redirect_back fallback_location: new_newsrooms_post_path(@newsroom), alert: e.message }
          format.json { render json: { error: e.message }, status: :unprocessable_entity }
        end
      end
    end
  end
end
