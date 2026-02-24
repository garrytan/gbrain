class Admin::DashboardController < Admin::BaseController
  def index
    @total_users = User.real.count
    @approved_members = Membership.approved.count
    @inner_circle_members = Membership.active.where(activation_source: "stripe").count
    @total_posts = Post.count
    @published_posts = Post.published.count
    @recent_users = User.includes(:membership).order(created_at: :desc).limit(5)
  end

  def funnel
    @days = parse_days
    cutoff = @days.days.ago

    @visitors = Rails.cache.fetch("funnel_visitors_#{@days}", expires_in: 5.minutes) do
      PosthogVisitorCountService.new.unique_visitors(days: @days)
    end

    @signups = User.real.where("created_at >= ?", cutoff).count
    @applications = Membership.where.not(applied_at: nil).where("applied_at >= ?", cutoff).count

    @visitor_to_signup_rate = @visitors && @visitors > 0 ? (@signups.to_f / @visitors * 100).round(1) : nil
    @signup_to_application_rate = @signups > 0 ? (@applications.to_f / @signups * 100).round(1) : nil
  end

  private

  def parse_days
    days = params[:days].to_i
    [1, 7, 30, 90].include?(days) ? days : 30
  end
end
