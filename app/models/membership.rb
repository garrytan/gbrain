class Membership < ApplicationRecord
  belongs_to :user
  belongs_to :approved_by, class_name: "User", optional: true

  STATUSES = %w[draft applied approved active expired rejected].freeze
  TYPES = %w[standard lifetime].freeze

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

  def skip_essay_validation?
    draft? || activation_source.present?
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
