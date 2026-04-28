# frozen_string_literal: true

module Newsrooms
  module Sources
    module X
      # Posts from a tracked X account, scoped to the current newsroom's
      # generated Posts (not raw tweets — those live under /sync).
      class PostsController < Newsrooms::BaseController
        permit roles: [:admin]

        def index
          @newsroom_x_account = @newsroom.newsroom_x_accounts.find(params[:x_id])
          @x_account = @newsroom_x_account.x_account
          post_ids = @newsroom.posts.from_x_account(@x_account.id).select("posts.id")
          posts = Post.where(id: post_ids)
            .newest_first
            .includes(:author, :channels, :page_positions, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
          @pagy, @posts = pagy(posts, limit: 20)
        end
      end
    end
  end
end
