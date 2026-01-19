class Admin::DashboardController < Admin::BaseController
  def index
    @total_users = User.count
    @verified_users = User.verified.count
    @pending_reviews = User.pending_review.count
    @total_posts = Post.count
    @published_posts = Post.published.count
    @pending_receipts = DonationReceipt.pending.count
    @recent_users = User.order(created_at: :desc).limit(5)
    @recent_receipts = DonationReceipt.pending.includes(:user).order(created_at: :desc).limit(5)
  end
end
