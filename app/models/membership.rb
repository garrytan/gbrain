class Membership < ApplicationRecord
  belongs_to :user
  belongs_to :approved_by, class_name: "User", optional: true

  STATUSES = %w[draft applied approved active expired rejected].freeze
  TYPES = %w[standard lifetime].freeze

  EXAMPLE_ANSWERS = {
    "grew_up" => "I grew up in Fremont, the child of working class Chinese American immigrants. They struggled and I wanted to give my parents and brother a home. I learned to make web pages, got a job, and helped my parents buy the home they live in now. It taught me tech is something that can create prosperity, and now I live in San Francisco, the city where I learned to code and started my first startup. I want prosperity for everyone.",
    "civic_anger_story" => "When Asian elders like Vicha Ratanapakdee were shoved, robbed, even killed on our streets, and DA Chesa Boudin's approach left our communities feeling unprotected, I was furious for our grandparents and our kids. At the same time, San Francisco removed algebra from middle schools, shutting our children out of opportunities in a city built on math and engineering. That's why we rolled up our sleeves and helped recall both the DA and school board — because our elders deserve safety and our children deserve a real education.",
    "most_broken" => "San Francisco makes it nearly impossible to build new housing. A single permit can take years and cost hundreds of thousands of dollars before you even break ground. Meanwhile rents keep climbing and young people and families keep leaving. The permitting system is broken and the people who benefit from scarcity have no incentive to fix it.",
    "influential_leader" => "San Jose Mayor Matt Mahan, now running for Governor of California, reshaped how I think about leadership because he actually cut homelessness by about 23%, built over 1,000 shelter beds, and is willing to stand up to special interests instead of just talking big. He's the rare YIMBY who also believes in public safety, shelter, and recovery — proof you can demand more housing and still insist on clean, safe, functional cities."
  }.freeze

  validates :status, inclusion: { in: STATUSES }
  validates :membership_type, inclusion: { in: TYPES }
  # Essay validations only apply to user-submitted applications (draft → applied).
  # Admin-granted memberships (activation_source present) skip these.
  validates :grew_up, :civic_anger_story, :most_broken, :influential_leader,
            length: { minimum: 80, message: "must be at least 80 characters" }, unless: :skip_essay_validation?
  validates :location, :civic_issues, :grew_up, :civic_anger_story,
            :most_broken, :influential_leader, presence: true, unless: :skip_essay_validation?
  validate :status_cannot_regress, if: :status_changed?

  scope :draft, -> { where(status: "draft") }
  scope :applied, -> { where(status: "applied") }
  scope :approved, -> { where(status: "approved") }
  scope :active, -> { where(status: "active") }
  scope :rejected, -> { where(status: "rejected") }
  scope :expired, -> { where(status: "expired") }
  scope :lifetime, -> { where(membership_type: "lifetime") }

  def draft?() = status == "draft"
  def active?() = status == "active"
  def lifetime?() = membership_type == "lifetime"
  def approved?() = status == "approved"
  def applied?() = status == "applied"
  def rejected?() = status == "rejected"
  def expired?() = status == "expired"

  def approve!(approved_by: nil)
    update!(status: "approved", approved_at: Time.current, approved_by: approved_by)
  end

  def reject!
    update!(status: "rejected", rejected_at: Time.current)
  end

  def unreject!
    update!(status: "applied", rejected_at: nil)
  end

  def unapprove!
    update!(status: "applied", approved_at: nil)
  end

  def edit_application!
    update!(status: "draft", applied_at: nil, evaluation_data: {})
  end

  def activate!(source:)
    update!(
      status: "active",
      activation_source: source,
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
  end

  def grant_lifetime!
    update!(
      status: "active",
      membership_type: "lifetime",
      activation_source: "admin",
      activated_at: Time.current,
      approved_at: approved_at || Time.current,
      expires_at: nil
    )
  end

  # Outreach step values (watermark of last outreach sent):
  #   nil      → no outreach sent
  #   step_1   → "what issues?" sent
  #   step_2   → "tell me more" sent
  #   step_2b  → terse-reply nudge sent
  OUTREACH_STEPS = %w[step_1 step_2 step_2b].freeze

  def skip_essay_validation?
    draft? || activation_source.present? || conversational_onboarding?
  end

  def conversational_onboarding?
    FeatureFlag.enabled?(:conversational_onboarding)
  end

  after_commit :check_auto_event_invites, if: -> { saved_change_to_status? && (active? || approved?) }

  private

  def check_auto_event_invites
    EventAutoInviteJob.perform_later(user_id)
  end

  # Valid forward transitions only — no going backward
  ALLOWED_TRANSITIONS = {
    "draft" => %w[applied],
    "applied" => %w[approved rejected draft],
    "approved" => %w[active applied],
    "active" => %w[expired],
    "rejected" => %w[applied],
    "expired" => %w[active]
  }.freeze

  def status_cannot_regress
    return if new_record?
    old_status = status_was
    return unless old_status

    allowed = ALLOWED_TRANSITIONS[old_status] || []
    unless allowed.include?(status)
      errors.add(:status, "cannot transition from #{old_status} to #{status}")
    end
  end
end
