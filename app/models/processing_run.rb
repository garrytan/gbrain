# Tracks overall ProcessJob executions - one row per job run
# Used for observability, debugging, and estimating job completion times
class ProcessingRun < ApplicationRecord
  belongs_to :x_post, optional: true
  belongs_to :post, optional: true
  belongs_to :content_bundle, optional: true
  has_many :outcomes, class_name: "ProcessingOutcome", dependent: :delete_all

  STATUSES = %w[running complete failed degraded timeout].freeze

  validates :job_id, presence: true, uniqueness: true
  validates :status, inclusion: { in: STATUSES }

  scope :recent, ->(since = 24.hours.ago) { where("started_at > ?", since).order(started_at: :desc) }
  scope :running, -> { where(status: "running") }
  scope :failed, -> { where(status: "failed") }
  scope :degraded, -> { where(status: "degraded") }
  scope :successful, -> { where(status: "complete") }

  # Create a new run tracking record
  def self.start!(job_id:, x_post: nil, post: nil, content_bundle: nil, estimated_duration_ms: nil, job_type: "ProcessJob")
    create!(
      job_id: job_id,
      job_type: job_type,
      x_post: x_post,
      post: post,
      content_bundle: content_bundle,
      status: "running",
      started_at: Time.current,
      estimated_duration_ms: estimated_duration_ms
    )
  end

  def complete!(final_step:)
    update!(
      status: "complete",
      final_step: final_step,
      completed_at: Time.current,
      duration_ms: calculate_duration_ms
    )
    update_outcome_counts!
  end

  def fail!(error:, final_step: nil)
    update!(
      status: "failed",
      final_step: final_step,
      completed_at: Time.current,
      duration_ms: calculate_duration_ms,
      error_class: error.class.name,
      error_message: error.message.truncate(1000),
      error_backtrace: error.backtrace&.first(20)&.join("\n")
    )
    update_outcome_counts!
  end

  def degrade!(reason:, details: {}, final_step: nil)
    update!(
      status: "degraded",
      final_step: final_step,
      completed_at: Time.current,
      duration_ms: calculate_duration_ms,
      degraded_reason: reason,
      degraded_details: details
    )
    update_outcome_counts!
  end

  def timeout!(final_step: nil)
    update!(
      status: "timeout",
      final_step: final_step,
      completed_at: Time.current,
      duration_ms: calculate_duration_ms,
      degraded_reason: "timeout"
    )
    update_outcome_counts!
  end

  def update_outcome_counts!
    update!(
      work_items_total: outcomes.count,
      work_items_success: outcomes.successes.count,
      work_items_failed: outcomes.failures.count
    )
  end

  def success_rate
    return 0 if work_items_total.zero?
    (work_items_success.to_f / work_items_total * 100).round(1)
  end

  def duration_seconds
    return nil unless duration_ms
    (duration_ms / 1000.0).round(1)
  end

  # Get the primary target (XPost or Post) for this run
  def target
    x_post || post
  end

  private

  def calculate_duration_ms
    return nil unless started_at
    ((Time.current - started_at) * 1000).round(1)
  end
end
