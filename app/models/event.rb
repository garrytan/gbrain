class Event < ApplicationRecord
  has_many :event_invitations, dependent: :destroy
  has_many :users, through: :event_invitations
  has_many :event_meeting_groups, dependent: :destroy
  has_many :event_meeting_emails, dependent: :destroy
  has_many :event_email_runs, dependent: :destroy

  validates :name, presence: true, uniqueness: true
  validates :score_threshold, numericality: { in: -100..100 }, allow_nil: true
  validates :drip_interval_days, numericality: { greater_than: 0 }

  DEFAULT_DRIP_TEMPLATES = {
    1 => {
      subject: "You're invited: {{event_name}}",
      body: "Hey {{first_name}} — I'd love to see you at our upcoming event.\n\n{{event_name}}\n{{event_date}}"
    },
    2 => {
      subject: "Quick reminder: {{event_name}}",
      body: "Hey {{first_name}} — just making sure you saw this. We'd love to have you join us.\n\n{{event_name}}\n{{event_date}}"
    },
    3 => {
      subject: "Last chance to RSVP: {{event_name}}",
      body: "Hey {{first_name}} — spots are filling up for this one. If you're interested, now's the time.\n\n{{event_name}}\n{{event_date}}"
    }
  }.freeze

  DEFAULT_CONFIRMATION_TEMPLATE = {
    subject: "You're confirmed: {{event_name}}",
    body: "Hey {{first_name}} — you're all set!\n\n{{event_name}}\n{{event_date}}\n{{location}}"
  }.freeze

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

  def has_custom_drip?(step)
    custom_field_present?("drip_#{step}")
  end

  def drip_subject_for(step, first_name: "there")
    template_subject("drip_#{step}", DEFAULT_DRIP_TEMPLATES[step], first_name: first_name)
  end

  def drip_body_for(step, first_name: "there")
    template_body("drip_#{step}", DEFAULT_DRIP_TEMPLATES[step], first_name: first_name)
  end

  def has_custom_confirmation?
    custom_field_present?("confirmation")
  end

  def confirmation_subject_for(first_name: "there")
    template_subject("confirmation", DEFAULT_CONFIRMATION_TEMPLATE, first_name: first_name)
  end

  def confirmation_body_for(first_name: "there")
    template_body("confirmation", DEFAULT_CONFIRMATION_TEMPLATE, first_name: first_name)
  end

  def interpolate_template(text, first_name: "there")
    result = text.to_s.dup
    result.gsub!("{{first_name}}", first_name.to_s)
    result.gsub!("{{event_name}}", name.to_s)
    result.gsub!("{{event_date}}", event_date&.strftime("%A, %B %d, %Y at %l:%M %p").to_s)
    result.gsub!("{{location}}", location.to_s)
    result
  end

  private

  def custom_field_present?(prefix)
    send(:"#{prefix}_subject").present? || send(:"#{prefix}_body").present?
  end

  def template_subject(prefix, defaults, first_name:)
    raw = send(:"#{prefix}_subject").presence || defaults[:subject]
    interpolate_template(raw, first_name: first_name)
  end

  def template_body(prefix, defaults, first_name:)
    raw = send(:"#{prefix}_body").presence || defaults[:body]
    interpolate_template(raw, first_name: first_name)
  end
end
