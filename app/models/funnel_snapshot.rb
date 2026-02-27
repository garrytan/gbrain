# Daily snapshot of onboarding funnel metrics.
# One row per calendar day, upserted hourly by FunnelSnapshotJob.
#
#   FunnelSnapshot.totals_for(30)
#   # => { visitors: 12345, signups: 200, applications: 50 }
#
class FunnelSnapshot < ApplicationRecord
  scope :for_range, ->(days) { where(date: days.days.ago.to_date..Date.current) }

  # Returns { visitors:, signups:, applications: } summed over the date range.
  # Visitors is nil if any row in range has nil visitors (PostHog was down).
  # Empty table returns { visitors: nil, signups: 0, applications: 0 }.
  def self.totals_for(days)
    snapshots = for_range(days)
    signups = snapshots.sum(:signups)
    applications = snapshots.sum(:applications)
    visitors = snapshots.where(visitors: nil).exists? || !snapshots.exists? ? nil : snapshots.sum(:visitors)
    { visitors: visitors, signups: signups, applications: applications }
  end
end
