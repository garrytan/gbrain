# frozen_string_literal: true

module Newsrooms
  module Posts
    class BylinesController < Newsrooms::BaseController
      include PostEditorShell

      permit roles: [:editor, :admin]

      def show
        @members = @newsroom.members.order(:name)
        @post_authors = @post.post_authors.ordered.includes(:user)
      end

      def update
        ActiveRecord::Base.transaction do
          @post.update!(byline_override: params.dig(:post, :byline_override))

          if params.key?(:author_ids)
            valid_ids = @newsroom.members.where(id: Array(params[:author_ids]).reject(&:blank?)).pluck(:id)
            @post.post_authors.destroy_all
            valid_ids.each_with_index do |user_id, idx|
              @post.post_authors.create!(user_id: user_id, position: idx)
            end
          end
        end

        redirect_to newsrooms_post_byline_path(@newsroom, @post), notice: "Byline updated"
      end
    end
  end
end
