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
  EMAIL_TYPES = %w[initial_invite follow_up you_should_meet save_the_date waitlist_invite static_content].freeze
  AUDIENCES = %w[all members_only non_members_only].freeze

  # Tokens supported in static_content subject/body. The Event model is the
  # source of truth for formatting — keep this list in sync with
  # EventEmailWriterService#build_static_content.
  STATIC_CONTENT_TOKENS = %w[first_name event_name event_date event_location].freeze

  belongs_to :event
  has_many :user_emails, dependent: :destroy

  # Length caps for static_content. 200 chars covers any reasonable email
  # subject (Gmail truncates around 70); 20k chars (~4000 words) is far
  # longer than any plausible announcement email and well under Resend's
  # 5 MB payload limit, preventing a pasted document from silently bloating
  # the run record and every job that deserializes it.
  STATIC_SUBJECT_MAX = 200
  STATIC_BODY_MAX = 20_000

  validates :status, inclusion: { in: STATUSES }
  validates :email_type, inclusion: { in: EMAIL_TYPES }
  validates :audience, inclusion: { in: AUDIENCES }
  validates :static_subject, :static_body, presence: true, if: :static_content?
  validates :static_subject, length: { maximum: STATIC_SUBJECT_MAX }, if: :static_content?
  validates :static_body, length: { maximum: STATIC_BODY_MAX }, if: :static_content?

  def static_content?
    email_type == "static_content"
  end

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
