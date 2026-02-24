# Service to query unique visitor counts from PostHog for the onboarding funnel.
#
# Usage:
#   PosthogVisitorCountService.new.unique_visitors(days: 30)
#   # => 1234 (integer) or nil on failure
#
class PosthogVisitorCountService
  include PosthogClient

  def self.posthog_timeout = 5 # user-facing, keep it snappy

  def unique_visitors(days:)
    result = posthog_query(<<~SQL)
      SELECT count(DISTINCT distinct_id)
      FROM events
      WHERE event = '$pageview'
        AND timestamp >= now() - INTERVAL #{days.to_i} DAY
    SQL
    result.dig(:results, 0, 0)&.to_i
  rescue => e
    Rails.logger.error("[PosthogVisitorCountService] #{e.message}")
    nil
  end
end
