class Admin::DashboardController < Admin::BaseController
  def index
    @total_users = User.real.count
    @approved_members = Membership.approved.count
    @inner_circle_members = Membership.active.where(activation_source: "stripe").count
    @total_posts = Post.count
    @published_posts = Post.published.count
    @recent_users = User.includes(:membership).order(created_at: :desc).limit(5)

    # Onboarding funnel (reads from denormalized daily snapshots)
    @days = parse_days
    totals = FunnelSnapshot.totals_for(@days)
    @visitors = totals[:visitors]
    @signups = totals[:signups]
    @applications = totals[:applications]

    @visitor_to_signup_rate = @visitors && @visitors > 0 ? (@signups.to_f / @visitors * 100).round(1) : nil
    @signup_to_application_rate = @signups > 0 ? (@applications.to_f / @signups * 100).round(1) : nil
  end

  private

  def parse_days
    days = params[:days].to_i
    [1, 7, 30, 90].include?(days) ? days : 30
  end
end
