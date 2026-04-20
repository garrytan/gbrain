# Records daily onboarding funnel snapshots per newsroom.
# One FunnelSnapshot row per (date, newsroom). Called hourly by
# FunnelSnapshotJob to keep today's row fresh across all newsrooms, and by
# the funnel:backfill rake task to populate historical data.
#
# Visitors are newsroom-scoped — derived from Ahoy::Visit.where(newsroom_id:).
# Signups and applications are currently site-wide concepts (one Membership
# per user, single signup flow). They are recorded against the default
# newsroom only; all other newsrooms store 0 until they grow their own
# signup flow.
#
#   FunnelSnapshotService.new.record_today
#   FunnelSnapshotService.new.backfill(days: 90)
#
class FunnelSnapshotService
  def record_today
    Newsroom.find_each { |n| upsert_snapshot(Date.current, n) }
  end

  def backfill(days:, logger: nil)
    start_date = days.days.ago.to_date
    end_date = Date.yesterday
    dates = (start_date..end_date).to_a
    newsrooms = Newsroom.all.to_a
    total = dates.size * newsrooms.size
    i = 0

    dates.each do |date|
      newsrooms.each do |newsroom|
        i += 1
        data = snapshot_data_for(date, newsroom)
        upsert_snapshot(date, newsroom, data)
        logger&.call "  [#{i}/#{total}] #{date} #{newsroom.slug} — visitors: #{data[:visitors] || 'nil'}, signups: #{data[:signups]}, applications: #{data[:applications]}"
      end
    end
  end

  private

  def default_newsroom_id
    @default_newsroom_id ||= Newsroom.default&.id
  end

  def snapshot_data_for(date, newsroom)
    {
      visitors: visitors_for_date(date, newsroom),
      signups: default_newsroom?(newsroom) ? User.real.where(created_at: date.all_day).count : 0,
      applications: default_newsroom?(newsroom) ? Membership.where.not(applied_at: nil).where(applied_at: date.all_day).count : 0
    }
  end

  def default_newsroom?(newsroom)
    newsroom.id == default_newsroom_id
  end

  # Distinct visitors for a newsroom on a date, from Ahoy. Returns nil on
  # failure so the snapshot records an explicit unknown rather than an
  # undercount.
  def visitors_for_date(date, newsroom)
    Ahoy::Visit
      .where(newsroom_id: newsroom.id)
      .where(started_at: date.all_day)
      .distinct
      .count(:visitor_token)
  rescue => e
    Rails.logger.error("[FunnelSnapshotService] Ahoy query failed for #{date} newsroom=#{newsroom.id}: #{e.message}")
    nil
  end

  def upsert_snapshot(date, newsroom, data = nil)
    data ||= snapshot_data_for(date, newsroom)
    snapshot = FunnelSnapshot.find_or_initialize_by(date: date, newsroom_id: newsroom.id)
    snapshot.update!(
      visitors: data[:visitors],
      signups: data[:signups],
      applications: data[:applications]
    )
  end
end
