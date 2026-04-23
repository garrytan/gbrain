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
  # ticketing_mode: string — "free" (RSVP-only) or "actblue" (paid tickets via ActBlue).
  # actblue_form_url: string (nullable) — full ActBlue contribution form URL.
  # actblue_form_slug: string (nullable, unique) — slug extracted from actblue_form_url, used to match incoming webhooks to events.
  # alternate_form_slugs: string[] — additional ActBlue form slugs that also route to this event (e.g. when a replacement form is published but the original must stay live). Matched via `? = ANY(alternate_form_slugs)` in Event.matching_actblue_slug.
  # ticket_tiers: jsonb — array of {name, amount_cents} pairs, e.g. [{"name": "VIP", "amount_cents": 25000}]. Webhook amount matching resolves to the first tier with matching amount_cents; unmatched amounts are flagged as custom_amount.

  has_many :event_invitations, dependent: :destroy
  has_many :users, through: :event_invitations
  has_many :event_waitlist_entries, dependent: :destroy
  has_many :event_meeting_groups, dependent: :destroy
  has_many :event_meeting_emails, dependent: :destroy
  # GenericEmailRuns can attach to an event optionally; on destroy the FK
  # nullifies (the run survives without context — see GenericEmailRun docs).
  has_many :generic_email_runs, dependent: :nullify

  # Events are authored and consumed in Pacific Time. The app's global
  # Time.zone is UTC, so Event explicitly parses and formats wall clocks in
  # this zone. Storage is UTC (Rails default) — the zone only governs how
  # the admin's input strings are interpreted and how dates are displayed.
  TIMEZONE = "Pacific Time (US & Canada)".freeze

  attr_writer :event_date_date, :event_time

  TICKETING_MODES = %w[free actblue].freeze

  validates :name, presence: true, uniqueness: true
  validates :score_threshold, numericality: { in: -100..100 }, allow_nil: true
  validates :ticketing_mode, inclusion: { in: TICKETING_MODES }
  validates :actblue_form_url, presence: true, if: :ticketed?
  validates :actblue_form_url, format: { with: /\Ahttps:\/\//i, message: "must be an HTTPS URL" }, allow_blank: true
  validate :ticket_tiers_structure

  # Matches an incoming ActBlue webhook slug against both the primary
  # actblue_form_slug and any alternate_form_slugs. Used when a replacement
  # ActBlue form is published but the original must keep working.
  scope :matching_actblue_slug, ->(slug) {
    where(actblue_form_slug: slug).or(where("? = ANY(alternate_form_slugs)", slug))
  }

  before_validation :combine_date_and_time
  before_validation :derive_actblue_form_slug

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

  def ticketed?
    ticketing_mode == "actblue"
  end

  # Returns the tier hash ({"name" => ..., "amount_cents" => ...}) whose amount
  # matches the given amount_cents, or nil when no tier matches. Callers treat
  # a nil return as "Custom / needs review".
  def tier_for(amount_cents)
    return nil if amount_cents.nil?
    Array(ticket_tiers).find { |t| t["amount_cents"].to_i == amount_cents.to_i }
  end

  # Human-friendly text serialization of ticket_tiers for the admin form.
  # One tier per line: "Name | dollars" (e.g. "Reserved Seat (GA) | 100").
  def ticket_tiers_text
    Array(ticket_tiers).map { |t| "#{t["name"]} | #{t["amount_cents"].to_i / 100.0}" }.join("\n")
  end

  def ticket_tiers_text=(text)
    return if text.nil?
    parsed = text.to_s.lines.map(&:strip).reject(&:blank?).map do |line|
      name, dollars = line.split("|", 2).map { |s| s&.strip }
      next nil if name.blank? || dollars.blank?
      cents = (dollars.to_f * 100).round
      { "name" => name, "amount_cents" => cents }
    end.compact
    self.ticket_tiers = parsed
  end

  def alternate_form_slugs_text
    Array(alternate_form_slugs).join(", ")
  end

  def alternate_form_slugs_text=(text)
    return if text.nil?
    self.alternate_form_slugs = text.to_s.split(",").map(&:strip).reject(&:blank?)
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

  # Number of confirmed seats — sums the `seats` column, not row count.
  # A single invitation with seats=3 represents three paid attendees.
  def confirmed_count
    event_invitations.confirmed.sum(:seats)
  end

  # Number of seats tied up in review rows that aren't already counted in
  # confirmed_count. These represent real money taken and real people
  # arriving — we count them against capacity so admins can't silently
  # over-confirm. Declining a review row frees the seats.
  #
  # IMPORTANT: excludes rows where status=confirmed because a confirmed
  # member's repeat-purchase path flags their EXISTING confirmed invitation
  # (status stays confirmed, needs_review flips true). If we summed the raw
  # needs_review scope we'd double-count those seats — once in confirmed_count
  # and again here — and push real spare capacity below the threshold.
  def pending_review_count
    event_invitations.needs_review.where.not(status: "confirmed").sum(:seats)
  end

  def at_capacity?
    capacity.present? && (confirmed_count + pending_review_count) >= capacity
  end

  def auto_invite_eligible_users
    return User.none unless score_threshold.present?

    User.joins(:membership, :applicant_screening)
      .where(memberships: { status: ["approved", "active"] })
      .where("applicant_screenings.affinity_score >= ?", score_threshold)
      .where.not(id: event_invitations.select(:user_id))
  end

  private

  # ActBlue webhook payloads do not include the form URL — only the slug
  # (e.g. "lurie-fireside-chat"). We derive it from actblue_form_url on save
  # so matching is an indexed lookup, not a LIKE scan.
  def derive_actblue_form_slug
    if actblue_form_url.blank?
      self.actblue_form_slug = nil
      return
    end
    path = URI.parse(actblue_form_url).path.to_s
    self.actblue_form_slug = path.split("/").reject(&:blank?).last
  rescue URI::InvalidURIError
    self.actblue_form_slug = nil
  end

  def ticket_tiers_structure
    return if ticket_tiers.blank?
    unless ticket_tiers.is_a?(Array) && ticket_tiers.all? { |t|
      t.is_a?(Hash) && t["name"].is_a?(String) && t["name"].present? &&
        t["amount_cents"].is_a?(Integer) && t["amount_cents"] > 0
    }
      errors.add(:ticket_tiers, "must be an array of {name, amount_cents} with string names and positive integer amounts")
      return
    end
    amounts = ticket_tiers.map { |t| t["amount_cents"] }
    errors.add(:ticket_tiers, "tier amounts must be unique") if amounts.uniq.length != amounts.length
  end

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
