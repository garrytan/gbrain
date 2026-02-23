class Admin::BaseController < ApplicationController
  before_action :require_admin
  before_action :set_nav_counts
  layout "admin"

  private

  def set_nav_counts
    @pending_count = Post.pending_review.count
    @generating_failed_count = Post.generating_or_failed.count
    @pending_memberships_count = Membership.applied.count
    @needs_review_replies_count = UserReply.where(inbox_status: %w[needs_review approved])
      .where.not(conversation_id: nil).distinct.count(:conversation_id)
    @draft_stories_count = Story.draft.count
  end
end
