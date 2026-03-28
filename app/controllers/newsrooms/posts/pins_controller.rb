module Newsrooms
  module Posts
    class PinsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post

      def create
        position = params[:position].to_i
        position = 1 if position < 1 || position > 5

        @post.pin_to_position!(position)
        notice = "Pinned \"#{@post.title.truncate(30)}\" to #{@post.pinned_position_name}"

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: newsrooms_posts_path(@newsroom), notice: notice }
        end
      end

      def destroy
        @post.unpin!
        notice = "Unpinned \"#{@post.title.truncate(30)}\""

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: newsrooms_posts_path(@newsroom), notice: notice }
        end
      end

      def positions
        occupied = PagePosition.where(page: "homepage").includes(:positionable).index_by(&:position)

        positions_data = PagePosition.positions_for("homepage").map do |pos, name|
          pp = occupied[pos]
          item = pp&.positionable
          {
            position: pos,
            name: name,
            post: item ? { id: item.id, title: item.try(:title)&.truncate(40), type: item.class.name } : nil,
            is_current: item == @post
          }
        end

        render json: {
          positions: positions_data,
          post_pinned_position: @post.pinned_position
        }
      end
    end
  end
end
