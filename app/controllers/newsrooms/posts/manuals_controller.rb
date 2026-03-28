module Newsrooms
  module Posts
    class ManualsController < Newsrooms::BaseController
      permit roles: [:author, :editor, :admin]

      def new
        @post = Post.new(author: current_user, newsroom: @newsroom)
        @eligible_users = User.eligible_for_byline
        @channels_by_type = Channel.active.ordered.group_by(&:channel_type)
      end

      def create
        create_params = post_params
        ordered_author_ids = create_params.delete(:ordered_author_ids)

        @post = Post.new(create_params)
        @post.author = current_user
        @post.newsroom = @newsroom

        if @post.save
          sync_post_authors(ordered_author_ids.presence || [current_user.id.to_s])
          redirect_to edit_newsrooms_post_path(@newsroom, @post), notice: "Post created as draft."
        else
          @eligible_users = User.eligible_for_byline
          @channels_by_type = Channel.active.ordered.group_by(&:channel_type)
          render :new, status: :unprocessable_entity
        end
      end

      private

      def post_params
        params.require(:post).permit(
          :title, :subtitle, :display_date,
          channel_ids: [],
          ordered_author_ids: [],
          structured_content: [:tldr, :body]
        )
      end

      def sync_post_authors(author_ids)
        return if author_ids.blank?

        author_ids = author_ids.map(&:to_i).uniq
        return if author_ids.empty?

        @post.post_authors.destroy_all
        author_ids.each_with_index do |user_id, idx|
          @post.post_authors.create!(user_id: user_id, position: idx)
        end

        @post.update_column(:author_id, author_ids.first)
      end
    end
  end
end
