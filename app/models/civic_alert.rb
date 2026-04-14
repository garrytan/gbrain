# Proactive, time-bound actionable item flagged from an upcoming meeting agenda
# or other civic data source.
#
# Different from NewsScanCluster (which is a retrospective story lead for coverage).
# CivicAlerts are forward-looking: "this vote is happening Tuesday, here's what's at stake."
#
# == Key Columns ==
# meeting_id: integer.
# meeting_agenda_item_id: integer (nullable).
# channel_id: integer (nullable).
# headline: string.
# summary: text (nullable). Plain-English "what's at stake and why it matters."
# score: integer (nullable). 0-100, same scale as worthiness_score.
# metadata: jsonb (nullable).
# dismissed: boolean.
#
class CivicAlert < ApplicationRecord
  # == Data Documentation ==
  # Proactive, time-bound actionable item flagged from a government meeting.
  #
  # == Status Lifecycle ==
  # dismissed: false → true (admin or auto-dismiss for low scores)
  #
  # == Key Columns ==
  # meeting_id: integer. Required.
  # meeting_agenda_item_id: integer (nullable). Links to specific agenda item.
  # channel_id: integer (nullable). Topic channel for the alert.
  # headline: string. Action-oriented headline.
  # summary: text (nullable). What's at stake and what to do.
  # score: integer (nullable). 0-100 worthiness score.
  # metadata: jsonb. Additional structured data from extraction.
  # dismissed: boolean. Default false.
  belongs_to :meeting
  belongs_to :meeting_agenda_item, optional: true
  belongs_to :channel, optional: true

  validates :headline, presence: true

  scope :visible, -> { where(dismissed: false) }
  scope :by_score, -> { order(score: :desc) }
  scope :upcoming, -> { joins(:meeting).where(meetings: { status: "scheduled" }) }
  scope :actionable, -> { visible.where("action_deadline > ?", Time.current) }
  scope :expiring_soon, -> { actionable.where(action_deadline: ..7.days.from_now) }
  scope :by_deadline, -> { order(Arel.sql("action_deadline ASC NULLS LAST")) }

  def expired?
    action_deadline.present? && action_deadline < Time.current
  end

  def days_until_deadline
    return nil unless action_deadline
    (action_deadline.to_date - Date.current).to_i
  end
end
