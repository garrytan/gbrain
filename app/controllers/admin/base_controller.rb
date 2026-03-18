class Admin::BaseController < ApplicationController
  include Authorizable

  before_action :build_admin_session
  before_action :require_admin_access
  before_action :set_admin_newsroom
  before_action :set_nav_counts
  layout "admin"

  private

  def build_admin_session
    @admin_session = AdminSession.new(user: current_user, session: session)
  end

  def require_admin_access
    unless @admin_session.access?
      redirect_to root_path, alert: "You are not authorized to access this page."
    end
  end

  def set_admin_newsroom
    Current.newsroom = @admin_session.newsroom
    @newsrooms = @admin_session.newsrooms
  end

  public

  def set_newsroom
    @admin_session.switch_newsroom(Newsroom.find_by(id: params[:newsroom_id]))
    redirect_back fallback_location: admin_root_path
  end

  def bust_nav_cache
    Rails.cache.delete("admin/nav_counts")
  end

  def parse_days
    days = params[:days].to_i
    [7, 30, 90].include?(days) ? days : 30
  end

  def safe_rate(numerator, denominator)
    return 0.0 if denominator == 0
    (numerator.to_f / denominator * 100).round(1)
  end

  def set_nav_counts
    counts = Rails.cache.fetch("admin/nav_counts", expires_in: 5.minutes) do
      writers = User.contributing_writers.select(:id, :name, :email_address).to_a
      pending_by_author = Post.pending_review.group(:author_id).count
      rejected_by_author = Post.rejected.group(:author_id).count

      {
        pending: Post.pending_review.count,
        generating_failed: Post.generating_or_failed.count,
        pending_memberships: Membership.applied.count,
        needs_review_replies: Admin::InboxController.needs_review_count,
        draft_stories: Story.draft.count,
        scheduled_threads: XThread.scheduled.count,
        pending_comments: Comment.pending_approval.count,
        active_blocks: IpBlock.blocks.count + DeviceBlock.blocks.count + IdentityBlock.count,
        pending_by_author: pending_by_author,
        rejected_by_author: rejected_by_author,
        contributing_writers: writers.map { |w| { id: w.id, name: w.display_name, email: w.email_address } }
      }
    end || {}

    @pending_count = counts[:pending]
    @generating_failed_count = counts[:generating_failed]
    @pending_memberships_count = counts[:pending_memberships]
    @needs_review_replies_count = counts[:needs_review_replies]
    @draft_stories_count = counts[:draft_stories]
    @scheduled_threads_count = counts[:scheduled_threads]
    @pending_comments_count = counts[:pending_comments]
    @active_blocks_count = counts[:active_blocks]
    @pending_by_author = counts[:pending_by_author] || {}
    @rejected_by_author = counts[:rejected_by_author] || {}
    @contributing_writers = counts[:contributing_writers] || []
  end
end
