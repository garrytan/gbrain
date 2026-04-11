# Represents a batch of AI-generated event emails (initial invite, follow-up, or you should meet).
#
# Events using EventEmailRun records opt out of the drip scheduler.
# All email types are manually generated → reviewed → sent.
#
class EventEmailRun < ApplicationRecord
  # == Data Documentation ==
  # Batch event email generation run. Uses BatchRunLifecycle concern.
  #
  # == Status Lifecycle ==
  # pending | generating | ready_for_review | sending | sent | failed
  #
  # == Key Columns ==
  # event_id: integer.
  # email_type: string.
  # status: string.
  # special_instructions: text (nullable).
  # total_count: integer.
  # generated_count: integer.
  # approved_count: integer.
  # sent_count: integer.
  # skipped_count: integer.
  # triggered_by: string (nullable).
  # generation_started_at: datetime (nullable).
  # generation_completed_at: datetime (nullable).
  # sent_at: datetime (nullable).
  # deleted_at: datetime (nullable).
  # audience: string.

  include BatchRunLifecycle

  STATUSES = %w[pending generating ready_for_review sending sent failed].freeze
  EMAIL_TYPES = %w[initial_invite follow_up you_should_meet save_the_date waitlist_invite].freeze
  AUDIENCES = %w[all members_only non_members_only].freeze

  belongs_to :event
  has_many :user_emails, dependent: :destroy

  validates :status, inclusion: { in: STATUSES }
  validates :email_type, inclusion: { in: EMAIL_TYPES }
  validates :audience, inclusion: { in: AUDIENCES }

  def approve_all!
    approved = user_emails.where(status: "generated")
                          .update_all(status: "approved", approved_at: Time.current)
    update!(approved_count: user_emails.where(status: "approved").count)
    { approved: approved, total_approved: reload.approved_count }
  end

  def regenerate!(special_instructions: nil)
    email_ids = user_emails.pluck(:id)

    ActiveRecord::Base.transaction do
      UserEmail.where(id: email_ids).update_all(
        status: "pending", generated_subject: nil, generated_body: nil,
        final_subject: nil, final_body: nil, diff: nil,
        error_message: nil, personal_references: {}
      )
      update!(special_instructions: special_instructions) if special_instructions.present?
      update!(
        status: "generating",
        generated_count: 0,
        generation_started_at: Time.current
      )
    end

    UserEmail.where(id: email_ids).find_each do |email|
      EventEmailGenerationJob.perform_later(email.id)
    end

    email_ids.size
  end
end
