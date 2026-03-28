# frozen_string_literal: true

module Newsrooms
  class DashboardController < Newsrooms::BaseController
    permit roles: [:author, :editor, :admin]

    def show
      @pending_count = posts_scope.pending_review.count
      @published_count = posts_scope.publicly_accessible.count
      @rejected_count = posts_scope.rejected.count
      @archived_count = posts_scope.archived.count
      @failed_count = posts_scope.generating_or_failed.count
      @total_count = posts_scope.count

      @recent_posts = posts_scope.newest_first.limit(5).includes(:author)
      @team_count = @newsroom.newsroom_memberships.count
    end
  end
end
