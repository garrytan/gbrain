class Admin::BaseController < ApplicationController
  before_action :require_admin
  before_action :set_nav_counts
  layout "admin"

  private

  def set_nav_counts
    @pending_count = Post.pending_review.count
    @generating_failed_count = Post.generating_or_failed.count
    @pending_memberships_count = Membership.applied.count
    @needs_review_replies_count = UserReply.needs_review.count
    @draft_stories_count = Story.draft.count
  end
end
