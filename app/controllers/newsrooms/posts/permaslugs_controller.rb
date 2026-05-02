module Newsrooms
  module Posts
    class PermaslugsController < Newsrooms::BaseController
      include PostEditorShell

      permit roles: [:editor, :admin]

      def index
        @permaslugs = @post.permaslugs.order(primary: :desc, created_at: :asc)
      end

      def new
      end

      def show
        @permaslug = @post.permaslugs.find(params[:id])
      rescue ActiveRecord::RecordNotFound
        redirect_to newsrooms_post_permaslugs_path(@newsroom, @post),
          alert: "Slug not found", status: :see_other
      end

      def create
        slug = params[:slug].to_s.strip.parameterize
        raw  = params[:slug].to_s

        if slug.blank?
          flash[:slug] = raw
          redirect_to new_newsrooms_post_permaslug_path(@newsroom, @post),
            alert: "Slug cannot be blank", status: :see_other
        elsif Permaslug.exists?(slug: slug)
          flash[:slug] = raw
          redirect_to new_newsrooms_post_permaslug_path(@newsroom, @post),
            alert: "Slug '#{slug}' is already taken", status: :see_other
        else
          @post.permaslugs.create!(slug: slug, primary: false)
          redirect_to newsrooms_post_permaslugs_path(@newsroom, @post),
            notice: "Slug '#{slug}' added", status: :see_other
        end
      rescue ActiveRecord::RecordNotUnique
        # Race: someone else created the same slug between exists? and create!.
        # Unique index on permaslugs.slug catches it; surface the same friendly alert.
        flash[:slug] = raw
        redirect_to new_newsrooms_post_permaslug_path(@newsroom, @post),
          alert: "Slug '#{slug}' is already taken", status: :see_other
      end

      def destroy
        permaslug = @post.permaslugs.find(params[:id])

        if permaslug.primary?
          redirect_to newsrooms_post_permaslugs_path(@newsroom, @post),
            alert: "Cannot delete the primary slug", status: :see_other
          return
        end

        permaslug.destroy!
        redirect_to newsrooms_post_permaslugs_path(@newsroom, @post),
          notice: "Slug deleted", status: :see_other
      rescue ActiveRecord::RecordNotFound
        redirect_to newsrooms_post_permaslugs_path(@newsroom, @post),
          alert: "Slug not found", status: :see_other
      end

      def promote
        permaslug = @post.permaslugs.find(params[:id])
        @post.update_slug!(permaslug.slug)
        # update_slug! creates a new primary Permaslug; reload so @post.to_param
        # picks up the fresh primary slug for the redirect URL.
        @post.reload
        redirect_to newsrooms_post_permaslugs_path(@newsroom, @post),
          notice: "Primary slug set to '#{permaslug.slug}'", status: :see_other
      rescue ActiveRecord::RecordNotFound
        redirect_to newsrooms_post_permaslugs_path(@newsroom, @post),
          alert: "Slug not found", status: :see_other
      end
    end
  end
end
