module Newsrooms
  module Posts
    class PermaslugsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def create
        slug = params[:slug].to_s.strip.parameterize
        error = nil

        if slug.blank?
          error = "Slug cannot be blank"
        elsif Permaslug.exists?(slug: slug)
          error = "Slug '#{slug}' is already taken"
        else
          @permaslug = @post.permaslugs.create!(slug: slug, primary: false)
        end

        respond_to do |format|
          if error
            format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", html: error) }
            format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: error }
          else
            format.turbo_stream
            format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Slug '#{slug}' added" }
          end
        end
      rescue => e
        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", html: "Failed to add slug: #{e.message}") }
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Failed to add slug: #{e.message}" }
        end
      end

      def destroy
        permaslug = @post.permaslugs.find(params[:id])

        if permaslug.primary?
          respond_to do |format|
            format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", html: "Cannot delete the primary slug") }
            format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Cannot delete the primary slug" }
          end
          return
        end

        permaslug.destroy!

        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.remove(ActionView::RecordIdentifier.dom_id(permaslug)) }
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Slug deleted" }
        end
      rescue ActiveRecord::RecordNotFound
        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", html: "Slug not found") }
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Slug not found" }
        end
      end

      def promote
        permaslug = @post.permaslugs.find(params[:id])
        @post.update_slug!(permaslug.slug)

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Primary slug set to '#{permaslug.slug}'" }
        end
      rescue ActiveRecord::RecordNotFound
        respond_to do |format|
          format.turbo_stream { render turbo_stream: turbo_stream.update("permaslug-flash", html: "Slug not found") }
          format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Slug not found" }
        end
      end
    end
  end
end
