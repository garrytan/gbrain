class SocialConnection < ApplicationRecord
  belongs_to :user

  PROVIDERS = %w[x linkedin meta].freeze

  validates :provider, presence: true, inclusion: { in: PROVIDERS }
  validates :uid, presence: true
  validates :verified_at, presence: true
  validates :provider, uniqueness: { scope: :user_id, conditions: -> { where(disconnected_at: nil) } }, if: -> { disconnected_at.nil? }
  validates :uid, uniqueness: { scope: :provider, conditions: -> { where(disconnected_at: nil) } }, if: -> { disconnected_at.nil? }

  scope :active, -> { where(disconnected_at: nil) }
  scope :disconnected, -> { where.not(disconnected_at: nil) }
  scope :x, -> { where(provider: "x") }
  scope :linkedin, -> { where(provider: "linkedin") }

  def active? = disconnected_at.nil?
  def disconnected? = disconnected_at.present?

  def soft_disconnect!
    update!(disconnected_at: Time.current)
  end
end
