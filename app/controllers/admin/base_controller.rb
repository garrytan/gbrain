class Admin::BaseController < ApplicationController
  before_action :require_admin
  before_action :set_nav_counts
  layout "admin"

  private

  def set_nav_counts
    counts = Rails.cache.fetch("admin/nav_counts", expires_in: 5.minutes) do
      {
        pending: Post.pending_review.count,
        generating_failed: Post.generating_or_failed.count,
        pending_memberships: Membership.applied.count,
        needs_review_replies: UserReply.where(inbox_status: %w[needs_review approved])
          .where.not(conversation_id: nil).distinct.count(:conversation_id),
        draft_stories: Story.draft.count,
        scheduled_threads: XThread.scheduled.count,
        pending_comments: Comment.pending_approval.count
      }
    end || {}

    @pending_count = counts[:pending]
    @generating_failed_count = counts[:generating_failed]
    @pending_memberships_count = counts[:pending_memberships]
    @needs_review_replies_count = counts[:needs_review_replies]
    @draft_stories_count = counts[:draft_stories]
    @scheduled_threads_count = counts[:scheduled_threads]
    @pending_comments_count = counts[:pending_comments]
  end
end
