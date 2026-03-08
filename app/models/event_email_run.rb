# Represents a batch of AI-generated event emails (initial invite, follow-up, or you should meet).
#
# Events using EventEmailRun records opt out of the drip scheduler.
# All email types are manually generated → reviewed → sent.
#
class EventEmailRun < ApplicationRecord
  include BatchRunLifecycle

  STATUSES = %w[pending generating ready_for_review sending sent failed].freeze
  EMAIL_TYPES = %w[initial_invite follow_up you_should_meet].freeze

  belongs_to :event
  has_many :user_emails, dependent: :destroy

  validates :status, inclusion: { in: STATUSES }
  validates :email_type, inclusion: { in: EMAIL_TYPES }
end
