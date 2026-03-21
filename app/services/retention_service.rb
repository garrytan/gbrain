# Computes Weekly Active User (WAU) sets and cohort retention matrix.
#
# Data flow:
#   Weekly cron job (RetentionSnapshotJob)
#     → compute_week(monday) → upserts RetentionSnapshot with WAU user_id set
#
#   Dashboard page load
#     → dashboard_data (cached 1h) → reads past weeks from snapshots,
#       computes current (incomplete) week live
#
#   WAU definition — any ONE of:
#     1. ArticleView with duration >= 60s
#     2. ChatMessage with role="user"
#     3. EventInvitation confirmed + event occurring that week
#     4. Comment created
#     5. UserReply received
#
class RetentionService
  COHORT_WEEKS = 8

  def self.dashboard_data
    Rails.cache.fetch("admin/retention_dashboard", expires_in: 1.hour) do
      new.build_dashboard_data
    end
  end

  def build_dashboard_data
    # Rolling 7-day WAU for the stat card (always a full week of data)
    current_wau = rolling_wau

    # Past completed weeks — read from snapshots
    current_week_start = Date.current.beginning_of_week(:monday)
    snapshots = RetentionSnapshot.where("week_start >= ? AND week_start < ?",
        current_week_start - COHORT_WEEKS.weeks, current_week_start)
      .order(week_start: :asc).to_a

    cohorts = build_cohort_matrix(snapshots)

    wau_start = Date.current - 6.days
    wau_end = Date.current
    { current_wau: current_wau, wau_range: "#{wau_start.strftime("%-m/%-d")}–#{wau_end.strftime("%-m/%-d")}", cohorts: cohorts }
  end

  # Compute and upsert a RetentionSnapshot for the given week.
  def compute_week(week_start)
    week_start = week_start.to_date.beginning_of_week(:monday)
    ids = wau_user_ids(week_start)

    snapshot = RetentionSnapshot.find_or_initialize_by(week_start: week_start)
    snapshot.update!(wau_count: ids.size, wau_user_ids: ids)
    Rails.cache.delete("admin/retention_dashboard")
    snapshot
  rescue ActiveRecord::RecordNotUnique
    retry
  end

  # Backfill snapshots for the last N completed weeks.
  def backfill(weeks: 12)
    current_week_start = Date.current.beginning_of_week(:monday)
    weeks.times do |i|
      week_start = current_week_start - (i + 1).weeks
      compute_week(week_start)
    end
  end

  # Rolling 7-day WAU count (today minus 6 days → today).
  def rolling_wau
    start = Date.current - 6.days
    wau_user_ids(start).size
  end

  # Returns array of user IDs who were WAU in the given Mon–Sun week.
  def wau_user_ids(week_start)
    week_start = week_start.to_date
    week_range = week_start.beginning_of_day..(week_start + 6.days).end_of_day

    ids = Set.new

    # 1. Read article for 60s+
    ids.merge(ArticleView.fully_read.where(visited_at: week_range).distinct.pluck(:user_id))

    # 2. Sent a chat message
    ids.merge(
      ChatMessage.user_messages.where(created_at: week_range)
        .joins(:chat_conversation).distinct.pluck("chat_conversations.user_id")
    )

    # 3. Confirmed for event occurring that week
    ids.merge(
      EventInvitation.confirmed.joins(:event)
        .where(events: { event_date: week_range }).distinct.pluck(:user_id)
    )

    # 4. Posted a comment
    ids.merge(Comment.where(created_at: week_range).distinct.pluck(:user_id))

    # 5. Replied to a digest
    ids.merge(UserReply.where(received_at: week_range).where.not(user_id: nil).distinct.pluck(:user_id))

    ids.to_a
  end

  private

  # Build the cohort retention triangle from snapshot rows.
  # Returns array (oldest first) of { week_label:, wau_count:, retention: [100, %, %, ...] }
  def build_cohort_matrix(snapshots)
    return [] if snapshots.empty?

    # Take last COHORT_WEEKS snapshots
    recent = snapshots.last(COHORT_WEEKS)

    # Index all snapshots by week_start for fast lookup
    snapshot_by_week = snapshots.index_by(&:week_start)

    recent.map do |snapshot|
      cohort_ids = snapshot.wau_user_ids || []
      next if cohort_ids.empty?

      cohort_set = cohort_ids.to_set
      retention = [100.0] # W0 is always 100%

      # For each subsequent week, compute what % of this cohort was still active
      week = snapshot.week_start + 1.week
      while (future_snapshot = snapshot_by_week[week])
        future_ids = (future_snapshot.wau_user_ids || []).to_set
        overlap = (cohort_set & future_ids).size
        pct = (overlap.to_f / cohort_ids.size * 100).round(1)
        retention << pct
        week += 1.week
      end

      {
        week_label: snapshot.week_start.strftime("%-m/%-d"),
        wau_count: snapshot.wau_count,
        retention: retention
      }
    end.compact
  end
end
