class Event < ApplicationRecord
  # == Data Documentation ==
  # Event.
  #
  # == Key Columns ==
  # name: string.
  # description: text (nullable).
  # event_date: datetime (nullable).
  # capacity: integer (nullable).
  # score_threshold: integer (nullable).
  # auto_invite_enabled: boolean.
  # location: string (nullable).
  # you_should_meet_generated_at: datetime (nullable).
  # you_should_meet_status: string (nullable).
  # you_should_meet_progress: string (nullable).
  # ysm_group_size: integer (nullable).
  # ysm_custom_instructions: text (nullable).
  # generation_started_at: datetime (nullable).
  # time_tbd: boolean.
  # location_confirmed: boolean.

  has_many :event_invitations, dependent: :destroy
  has_many :users, through: :event_invitations
  has_many :event_waitlist_entries, dependent: :destroy
  has_many :event_meeting_groups, dependent: :destroy
  has_many :event_meeting_emails, dependent: :destroy
  has_many :event_email_runs, dependent: :destroy

  # Events are authored and consumed in Pacific Time. The app's global
  # Time.zone is UTC, so Event explicitly parses and formats wall clocks in
  # this zone. Storage is UTC (Rails default) — the zone only governs how
  # the admin's input strings are interpreted and how dates are displayed.
  TIMEZONE = "Pacific Time (US & Canada)".freeze

  attr_writer :event_date_date, :event_time

  validates :name, presence: true, uniqueness: true
  validates :score_threshold, numericality: { in: -100..100 }, allow_nil: true

  before_validation :combine_date_and_time

  # Single source of truth for event date display. Always renders in
  # Pacific Time regardless of the app's global Time.zone.
  # Returns "Monday, April 27, 2026" when time TBD,
  # or "Monday, April 27, 2026 at 6:30 PM" when time is set.
  def formatted_date
    return nil unless event_date
    pt = event_date.in_time_zone(TIMEZONE)
    if time_tbd
      pt.strftime("%A, %B %d, %Y")
    else
      pt.strftime("%A, %B %d, %Y at %-l:%M %p")
    end
  end

  def has_confirmed_time?
    event_date.present? && !time_tbd
  end

  def has_confirmed_location?
    location.present? && location_confirmed
  end

  def ready_for_invite_emails?
    has_confirmed_time? && has_confirmed_location?
  end

  def confirmed_count
    event_invitations.confirmed.count
  end

  def at_capacity?
    capacity.present? && confirmed_count >= capacity
  end

  def auto_invite_eligible_users
    return User.none unless score_threshold.present?

    User.joins(:membership, :applicant_screening)
      .where(memberships: { status: ["approved", "active"] })
      .where("applicant_screenings.affinity_score >= ?", score_threshold)
      .where.not(id: event_invitations.select(:user_id))
  end

  private

  def combine_date_and_time
    return unless @event_date_date.present?
    zone = ActiveSupport::TimeZone[TIMEZONE]
    if @event_time.present?
      self.event_date = zone.parse("#{@event_date_date} #{@event_time}")
      self.time_tbd = false
    else
      self.event_date = zone.parse("#{@event_date_date} 00:00")
      self.time_tbd = true
    end
  end
end
