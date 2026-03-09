class Admin::EmailStatsController < Admin::BaseController
  def show
    @days = parse_days
    since = @days.days.ago.beginning_of_day

    cached = Rails.cache.fetch("admin/email_stats/#{@days}", expires_in: 5.minutes) do
      stats = EmailEvent.aggregate_stats(since: since)
      {
        stats: stats,
        unique_clicked: EmailEvent.unique_clicked_count(since: since),
        mailer_breakdown: EmailEvent.mailer_breakdown(since: since),
        unique_clicks_by_mailer: EmailEvent.unique_clicks_by_mailer(since: since),
        weekly_sent: EmailEvent.weekly_sent_by_mailer(since: since),
        weekly_clicks: EmailEvent.weekly_unique_clicks_by_mailer(since: since),
        top_clicked: EmailEvent.top_clicked_urls(since: since),
        unengaged: EmailEvent.unengaged_member_count(since: since),
        daily_clicks_by_mailer: build_daily_clicks_by_mailer(since)
      }
    end

    @stats = cached[:stats]
    @sent = @stats["sent"] || 0
    @delivered = @stats["delivered"] || 0
    @unique_clicked = cached[:unique_clicked]
    @click_rate = [safe_rate(@unique_clicked, @delivered), 100.0].min
    @unengaged = cached[:unengaged]

    @mailer_stats = build_mailer_stats(
      cached[:mailer_breakdown],
      cached[:unique_clicks_by_mailer],
      cached[:daily_clicks_by_mailer]
    )
    @weekly_breakdown = build_weekly_breakdown(cached[:weekly_sent], cached[:weekly_clicks])
    @top_clicked = cached[:top_clicked]
  end

  private

  def build_mailer_stats(mailer_breakdown, clicks_by_mailer, daily_clicks)
    result = Hash.new { |h, k| h[k] = Hash.new(0) }
    mailer_breakdown.each { |(mailer, event_type), count| result[mailer][event_type.to_sym] = count }

    result.map do |mailer, counts|
      sent = counts[:sent]; delivered = counts[:delivered]
      unique_clicks = clicks_by_mailer[mailer] || 0
      {
        mailer: mailer,
        sent: sent, delivered: delivered,
        click_rate: [safe_rate(unique_clicks, delivered), 100.0].min,
        unique_clicks: unique_clicks,
        total_click_events: counts[:clicked],
        sparkline: daily_clicks[mailer] || []
      }
    end.sort_by { |row| -(row[:sent] || 0) }
  end

  def build_weekly_breakdown(weekly_sent, weekly_clicks)
    weeks = Set.new
    weekly_sent.each { |(_, week), _| weeks << week }
    weekly_clicks.each { |(_, week), _| weeks << week }

    weeks.sort.reverse.map do |week|
      mailers = {}
      weekly_sent.each do |(mailer, w), count|
        next unless w == week
        mailers[mailer] ||= { sent: 0, unique_clicks: 0, click_rate: 0.0 }
        mailers[mailer][:sent] = count
      end
      weekly_clicks.each do |(mailer, w), count|
        next unless w == week
        mailers[mailer] ||= { sent: 0, unique_clicks: 0, click_rate: 0.0 }
        mailers[mailer][:unique_clicks] = count
      end
      mailers.each { |_, data| data[:click_rate] = [safe_rate(data[:unique_clicks], data[:sent]), 100.0].min }
      { week: week, mailers: mailers.sort_by { |_, v| -(v[:sent] || 0) }.to_h }
    end
  end

  def build_daily_clicks_by_mailer(since)
    raw = EmailEvent.where("created_at >= ?", since)
      .where(event_type: "clicked").where.not(mailer_class: nil)
      .group(:mailer_class, Arel.sql("DATE(created_at)"))
      .distinct.count(:resend_email_id)

    by_mailer = Hash.new { |h, k| h[k] = {} }
    raw.each { |(mailer, date), count| by_mailer[mailer][date.to_s] = count }

    dates = (since.to_date..Date.current).map(&:to_s)
    by_mailer.transform_values { |days| dates.map { |d| days[d] || 0 } }
  end
end
