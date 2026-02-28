# Records daily onboarding funnel snapshots (visitors, signups, applications).
# Called hourly by FunnelSnapshotJob to keep today's row fresh, and by the
# funnel:backfill rake task to populate historical data.
#
#   FunnelSnapshotService.new.record_today
#   FunnelSnapshotService.new.backfill(days: 90)
#
class FunnelSnapshotService
  include PosthogClient

  def record_today
    upsert_snapshot(Date.current)
  end

  def backfill(days:, logger: nil)
    start_date = days.days.ago.to_date
    end_date = Date.yesterday
    dates = (start_date..end_date).to_a
    total = dates.size

    dates.each_with_index do |date, i|
      existing = FunnelSnapshot.find_by(date: date)
      if existing&.visitors.present?
        logger&.call "  [#{i + 1}/#{total}] #{date} — skipped (already has visitors: #{existing.visitors})"
        next
      end

      data = snapshot_data_for(date)
      upsert_snapshot(date, data)
      logger&.call "  [#{i + 1}/#{total}] #{date} — visitors: #{data[:visitors] || 'nil'}, signups: #{data[:signups]}, applications: #{data[:applications]}"
    end
  end

  private

  def snapshot_data_for(date)
    {
      visitors: visitors_for_date(date),
      signups: User.real.where(created_at: date.all_day).count,
      applications: Membership.where.not(applied_at: nil).where(applied_at: date.all_day).count
    }
  end

  def visitors_for_date(date)
    next_date = date + 1.day
    result = posthog_query(<<~SQL)
      SELECT count(DISTINCT distinct_id)
      FROM events
      WHERE event = '$pageview'
        AND timestamp >= '#{date.iso8601}'
        AND timestamp < '#{next_date.iso8601}'
    SQL
    result.dig(:results, 0, 0)&.to_i
  rescue => e
    Rails.logger.error("[FunnelSnapshotService] PostHog query failed for #{date}: #{e.message}")
    nil
  end

  def upsert_snapshot(date, data = nil)
    data ||= snapshot_data_for(date)
    snapshot = FunnelSnapshot.find_or_initialize_by(date: date)
    snapshot.update!(
      visitors: data[:visitors],
      signups: data[:signups],
      applications: data[:applications]
    )
  end
end
