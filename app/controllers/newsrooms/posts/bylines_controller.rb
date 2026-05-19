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
            # Preserve input order from params. The previous implementation used
            # `where(id: input).pluck(:id)`, which drops the input order and
            # returns rows in PG-defined order — usually insertion order, but
            # not guaranteed. That made byline order non-deterministic in prod
            # and surfaced as an intermittent test failure in this file.
            input_ids = Array(params[:author_ids]).reject(&:blank?).map(&:to_i)
            valid_id_set = @newsroom.members.where(id: input_ids).pluck(:id).to_set
            ordered_ids = input_ids.uniq.select { |id| valid_id_set.include?(id) }

            @post.post_authors.destroy_all
            ordered_ids.each_with_index do |user_id, idx|
              @post.post_authors.create!(user_id: user_id, position: idx)
            end
          end
        end

        redirect_to newsrooms_post_byline_path(@newsroom, @post), notice: "Byline updated"
      end
    end
  end
end
