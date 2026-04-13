# frozen_string_literal: true

# Invitation link for joining a newsroom with a specific role.
#
# Flow: Admin generates link → sends via email/Slack/text → person clicks →
# sign in or register → accept or decline → they're in as a NewsroomMembership.
#
class NewsroomInvitation < ApplicationRecord
  # == Data Documentation ==
  # Token-based invitation to join a newsroom with a specific role.
  # Flow: admin creates → sends link → recipient clicks → accepts → becomes NewsroomMembership.
  #
  # == Key Columns ==
  # token: string (unique, generated on create).
  # role: string (from NewsroomMembership::ROLES).
  # email: string (nullable, recipient hint).
  # expires_at: datetime (defaults to 7 days from creation).
  # accepted_at: datetime (nullable, set on acceptance).
  #
  # == Status Lifecycle ==
  # pending → accepted (via accept!) OR expired (expires_at passes).
  #
  # == Relationships ==
  # belongs_to :newsroom
  # belongs_to :invited_by (User)
  # belongs_to :accepted_by (User, optional)
  ROLES = NewsroomMembership::ROLES
  DEFAULT_EXPIRY = 7.days

  belongs_to :newsroom
  belongs_to :invited_by, class_name: "User"
  belongs_to :accepted_by, class_name: "User", optional: true

  validates :token, presence: true, uniqueness: true
  validates :role, presence: true, inclusion: { in: ROLES }
  validates :expires_at, presence: true

  before_validation :generate_token, on: :create
  before_validation :set_default_expiry, on: :create

  scope :pending, -> { where(accepted_at: nil).where("expires_at > ?", Time.current) }
  scope :accepted, -> { where.not(accepted_at: nil) }
  scope :expired, -> { where(accepted_at: nil).where("expires_at <= ?", Time.current) }

  def pending?
    accepted_at.nil? && expires_at > Time.current
  end

  def accepted?
    accepted_at.present?
  end

  def expired?
    accepted_at.nil? && expires_at <= Time.current
  end

  def accept!(user)
    return false if accepted? || expired?

    transaction do
      update!(accepted_at: Time.current, accepted_by: user)
      newsroom.newsroom_memberships.find_or_create_by!(user: user) do |membership|
        membership.role = role
      end
    end
    true
  end

  def invitation_url
    Rails.application.routes.url_helpers.newsrooms_guest_invitation_url(newsroom.slug, token, host: newsroom.outlet.host)
  end

  private

  def generate_token
    self.token ||= SecureRandom.urlsafe_base64(32)
  end

  def set_default_expiry
    self.expires_at ||= DEFAULT_EXPIRY.from_now
  end
end
