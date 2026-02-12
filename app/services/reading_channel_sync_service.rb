# Syncs reading behavior to UserChannelPreferences
#
# For each user with engaged article views (30s+) in the last 30 days,
# looks at which channels they read about. If 2+ engaged reads in a channel,
# auto-upserts a UserChannelPreference with source: "reading_behavior".
#
# Never overwrites explicit preferences (profile_issue, profile_politician, memory, explicit).
#
# Usage:
#   ReadingChannelSyncService.new.sync_all
#
class ReadingChannelSyncService
  include VerboseLogging

  LOOKBACK_DAYS = 30
  MIN_ENGAGED_READS = 2
  ENGAGED_DURATION = 30 # seconds

  def sync_all
    results = { created: 0, updated: 0, skipped: 0, users_processed: 0 }
    log "[ReadingChannelSyncService].sync_all - starting (#{LOOKBACK_DAYS}-day lookback, #{MIN_ENGAGED_READS}+ reads threshold)"

    user_ids = ArticleView.engaged.where(visited_at: LOOKBACK_DAYS.days.ago..).select(:user_id).distinct
    total = user_ids.count
    log "[ReadingChannelSyncService].sync_all - found #{total} users with engaged reads"

    indent do
      User.where(id: user_ids).find_each.with_index do |user, idx|
        results[:users_processed] += 1
        sync_user(user, results)
        log "[ReadingChannelSyncService].sync_all - [#{idx + 1}/#{total}] processed #{user.name || user.email_address}" if (idx + 1) % 50 == 0
      end
    end

    log "[ReadingChannelSyncService].sync_all - complete: #{results[:created]} created, #{results[:updated]} updated, #{results[:skipped]} skipped (#{results[:users_processed]} users)"
    results
  end

  private

  def sync_user(user, results)
    channel_stats = user.article_views
      .engaged
      .where(visited_at: LOOKBACK_DAYS.days.ago..)
      .joins(post: { post_classifications: :channel })
      .where.not(channels: { channel_type: "system" })
      .group("channels.id")
      .pluck(Arel.sql("channels.id, count(*), sum(article_views.duration_seconds)"))

    channel_stats.each do |channel_id, read_count, total_seconds|
      next if read_count < MIN_ENGAGED_READS

      existing = UserChannelPreference.find_by(user: user, channel_id: channel_id)

      # Never overwrite explicit preferences
      if existing && existing.source != "reading_behavior"
        results[:skipped] += 1
        next
      end

      confidence = case read_count
      when 2..4 then 40
      when 5..9 then 70
      else 90
      end

      reasoning = "Read #{read_count} articles (#{(total_seconds / 60.0).round}m total in last #{LOOKBACK_DAYS} days)"

      if existing
        existing.update!(confidence: confidence, reasoning: reasoning)
        results[:updated] += 1
      else
        UserChannelPreference.create!(
          user: user,
          channel_id: channel_id,
          stance: "interested",
          confidence: confidence,
          source: "reading_behavior",
          reasoning: reasoning
        )
        results[:created] += 1
      end
    end
  end
end
