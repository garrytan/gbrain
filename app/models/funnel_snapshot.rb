# Daily snapshot of onboarding funnel metrics.
# One row per calendar day, upserted hourly by FunnelSnapshotJob.
#
#   FunnelSnapshot.totals_for(30)
#   # => { visitors: 12345, signups: 200, applications: 50 }
#
class FunnelSnapshot < ApplicationRecord
  validates :date, presence: true, uniqueness: true
  validates :signups, :applications, numericality: { greater_than_or_equal_to: 0 }

  # for_range(1) = today only, for_range(7) = last 7 calendar days, etc.
  scope :for_range, ->(days) { where(date: (days - 1).days.ago.to_date..Date.current) }

  # Returns { visitors:, signups:, applications: } summed over the date range.
  # Single query using BOOL_OR to detect nil visitors.
  # Empty table returns { visitors: nil, signups: 0, applications: 0 }.
  def self.totals_for(days)
    row = for_range(days).pick(
      Arel.sql("SUM(signups)"),
      Arel.sql("SUM(applications)"),
      Arel.sql("SUM(visitors)"),
      Arel.sql("BOOL_OR(visitors IS NULL)"),
      Arel.sql("COUNT(*)")
    )
    return { visitors: nil, signups: 0, applications: 0 } unless row&.last&.positive?
    sum_signups, sum_apps, sum_visitors, has_nil, _count = row
    {
      visitors: has_nil ? nil : sum_visitors,
      signups: sum_signups || 0,
      applications: sum_apps || 0
    }
  end
end
