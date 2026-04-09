module Newsrooms
  module Posts
    class BookmarksController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def create
        note = @post.post_notes.find_or_initialize_by(author: current_user)
        note.assign_attributes(bookmark_params)
        note.save!
        note.notify_folder_change!

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: newsrooms_post_path(@newsroom, @post), notice: "Bookmarked" }
        end
      rescue ActiveRecord::RecordInvalid => e
        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.update("flash", html: e.record.errors.full_messages.join(", ")) }
          format.html { redirect_back fallback_location: newsrooms_post_path(@newsroom, @post), alert: e.record.errors.full_messages.join(", ") }
        end
      end

      def update
        note = @post.bookmark_for(current_user)
        unless note
          respond_to do |format|
            format.turbo_stream { head :not_found }
            format.html { redirect_back fallback_location: newsrooms_post_path(@newsroom, @post), alert: "No bookmark found" }
          end
          return
        end

        if params[:resolved].to_s == "true"
          note.resolve!(by: current_user)
        elsif params[:resolved].to_s == "false"
          note.unresolve!
        end
        note.assign_attributes(bookmark_params)
        note.save!
        note.notify_folder_change!

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: newsrooms_post_path(@newsroom, @post), notice: "Bookmark updated" }
        end
      rescue ActiveRecord::RecordInvalid => e
        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.update("flash", html: e.record.errors.full_messages.join(", ")) }
          format.html { redirect_back fallback_location: newsrooms_post_path(@newsroom, @post), alert: e.record.errors.full_messages.join(", ") }
        end
      end

      def destroy
        @post.bookmark_for(current_user)&.destroy

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: newsrooms_post_path(@newsroom, @post), notice: "Unbookmarked" }
        end
      end

      private

      def bookmark_params = params.permit(:body, :priority, :bookmark_folder_id)
    end
  end
end
