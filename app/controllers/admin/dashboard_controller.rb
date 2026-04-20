class Admin::DashboardController < Admin::BaseController
  def index
    @total_users = User.real.count
    @approved_members = Membership.approved.count
    @inner_circle_members = Membership.active.where(activation_source: "stripe").count
    @total_posts = Post.count
    @published_posts = Post.published.count
    @recent_users = User.includes(:membership).order(created_at: :desc).limit(5)

    # Outreach pipeline counts (conversational onboarding)
    applied = Membership.where(status: "applied", membership_version: Membership::VERSION_CONVERSATIONAL).where(skipped_at: nil)
    @outreach_new = applied.where(outreach_step: nil).count
    @outreach_awaiting = applied.where.not(outreach_step: nil).count
    @outreach_accepted_today = Membership.where(status: "approved")
      .where("approved_at >= ?", Time.current.beginning_of_day).count

    # Onboarding funnel
    # Visitors from denormalized Ahoy snapshots; everything else live.
    #
    #   [Visitors] → [Signups] → [Address] → [Civic] → [Essays] → [Submitted]
    #    snapshot     ←────────── live cohort queries ──────────────→
    #
    @days = parse_days
    @channel = parse_channel
    @newsrooms = Newsroom.order(:name).to_a
    @funnel_newsroom = parse_newsroom
    current = funnel_for_range((@days - 1).days.ago.beginning_of_day..Time.current.end_of_day)

    @visitors      = current[:visitors]
    @signups       = current[:signups]
    @app_address   = current[:app_address]
    @app_civic     = current[:app_civic]
    @app_essays    = current[:app_essays]
    @app_submitted = current[:app_submitted]

    @visitor_to_signup_rate  = current[:rates][:visitor_to_signup]
    @signup_to_address_rate  = current[:rates][:signup_to_address]
    @address_to_civic_rate   = current[:rates][:address_to_civic]
    @civic_to_essays_rate    = current[:rates][:civic_to_essays]
    @essays_to_submitted_rate = current[:rates][:essays_to_submitted]

    # Weekly trends: always 7-day windows regardless of selected period.
    # Windows are non-overlapping: current = days 0-6, week1 = days 7-13, week2 = days 14-20, etc.
    trend_days = 7
    current_week = funnel_for_range(6.days.ago.beginning_of_day..Time.current.end_of_day)
    @current_week_rates = current_week[:rates]
    @current_range_label = 6.days.ago.to_date.strftime("%-m/%-d") + " - " + Date.current.strftime("%-m/%-d")

    @weekly_trends = (1..4).map do |i|
      range_start = (trend_days * (i + 1) - 1).days.ago.beginning_of_day
      range_end = (trend_days * i).days.ago.end_of_day
      week = funnel_for_range(range_start..range_end)
      {
        label: range_start.to_date.strftime("%-m/%-d") + " - " + range_end.to_date.strftime("%-m/%-d"),
        rates: week[:rates]
      }
    end

    # Member retention (cached 1h, past weeks from snapshots, current week live)
    retention = RetentionService.dashboard_data
    @current_wau = retention[:current_wau]
    @wau_range = retention[:wau_range]
    @retention_cohorts = retention[:cohorts]
  end

  private

  def parse_days
    days = params[:days].to_i
    [1, 7, 30, 90].include?(days) ? days : 7
  end

  def parse_channel
    channel = params[:channel]
    %w[email_grabber apply login].include?(channel) ? channel : nil
  end

  # Picks the newsroom to scope funnel visitors/snapshots to. Falls back to
  # Current.newsroom (set from the request host) and then to the default.
  def parse_newsroom
    slug = params[:newsroom]
    if slug.present?
      Newsroom.find_by(slug: slug) || Current.newsroom || Newsroom.default
    else
      Current.newsroom || Newsroom.default
    end
  end

  def funnel_for_range(range)
    visitors = FunnelSnapshot.visitors_for(range.begin.to_date..range.end.to_date, newsroom: @funnel_newsroom)

    users_scope = User.real.where(created_at: range)
    users_scope = users_scope.where("signup_metadata->>'account_creation_channel' = ?", @channel) if @channel

    signups = users_scope.count

    memberships_scope = Membership.joins(:user).merge(User.real).where(created_at: range)
    memberships_scope = memberships_scope.where("users.signup_metadata->>'account_creation_channel' = ?", @channel) if @channel

    app_address, app_civic, app_essays, app_submitted = memberships_scope.pick(
      Arel.sql("COUNT(CASE WHEN location IS NOT NULL AND location != '' THEN 1 END)"),
      Arel.sql("COUNT(CASE WHEN current_step >= 2 OR applied_at IS NOT NULL THEN 1 END)"),
      Arel.sql("COUNT(CASE WHEN current_step >= 3 OR applied_at IS NOT NULL THEN 1 END)"),
      Arel.sql("COUNT(CASE WHEN applied_at IS NOT NULL THEN 1 END)")
    )

    {
      visitors: visitors, signups: signups,
      app_address: app_address, app_civic: app_civic,
      app_essays: app_essays, app_submitted: app_submitted,
      rates: {
        visitor_to_signup: !@channel && visitors && visitors > 0 ? smart_round(signups.to_f / visitors * 100) : nil,
        signup_to_address: signups > 0 ? smart_round(app_address.to_f / signups * 100) : 0.0,
        address_to_civic: app_address > 0 ? smart_round(app_civic.to_f / app_address * 100) : 0.0,
        civic_to_essays: app_civic > 0 ? smart_round(app_essays.to_f / app_civic * 100) : 0.0,
        essays_to_submitted: app_essays > 0 ? smart_round(app_submitted.to_f / app_essays * 100) : 0.0
      }
    }
  end

  # Round to 1 decimal, but use 2 decimals if it would show 0.0 for a non-zero value
  def smart_round(value)
    rounded = value.round(1)
    rounded == 0.0 && value != 0 ? value.round(2) : rounded
  end
end
