class Admin::DashboardController < Admin::BaseController
  def index
    @total_users = User.real.count
    @approved_members = Membership.approved.count
    @inner_circle_members = Membership.active.where(activation_source: "stripe").count
    @total_posts = Post.count
    @published_posts = Post.published.count
    @recent_users = User.includes(:membership).order(created_at: :desc).limit(5)
  end
end
