# Daily snapshot of onboarding funnel metrics.
# One row per calendar day, upserted hourly by FunnelSnapshotJob.
#
#   FunnelSnapshot.totals_for(30)
#   # => { visitors: 12345, signups: 200, applications: 50 }
#
class FunnelSnapshot < ApplicationRecord
  # == Data Documentation ==
  # FunnelSnapshot.
  #
  # == Key Columns ==
  # date: date.
  # visitors: integer (nullable).
  # signups: integer.
  # applications: integer.

  validates :date, presence: true, uniqueness: true
  validates :signups, :applications, numericality: { greater_than_or_equal_to: 0 }

  # for_range(1) = today only, for_range(7) = last 7 calendar days, etc.
  scope :for_range, ->(days) { where(date: (days - 1).days.ago.to_date..Date.current) }

  # Summed visitor count for a Date range. Returns nil if no snapshots exist
  # or if any day in the range has a nil visitor count (conservative: partial
  # data → show N/A rather than an undercount).
  def self.visitors_for(date_range)
    row = where(date: date_range).pick(
      Arel.sql("SUM(visitors)"),
      Arel.sql("BOOL_OR(visitors IS NULL)"),
      Arel.sql("COUNT(*)")
    )
    return nil unless row&.last&.positive?
    sum_visitors, has_nil, _count = row
    has_nil ? nil : sum_visitors
  end

  # Returns { visitors:, signups:, applications: } summed over the date range.
  # Single query for signups/applications; delegates visitor count to visitors_for.
  # Empty table returns { visitors: nil, signups: 0, applications: 0 }.
  def self.totals_for(days)
    date_range = (days - 1).days.ago.to_date..Date.current
    row = for_range(days).pick(
      Arel.sql("SUM(signups)"),
      Arel.sql("SUM(applications)"),
      Arel.sql("COUNT(*)")
    )
    return { visitors: nil, signups: 0, applications: 0 } unless row&.last&.positive?
    sum_signups, sum_apps, _count = row
    {
      visitors: visitors_for(date_range),
      signups: sum_signups || 0,
      applications: sum_apps || 0
    }
  end
end
