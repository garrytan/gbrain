class CronLog < ApplicationRecord
  # == Data Documentation ==
  # Log entry for cron job execution. Tracks duration and success/failure.
  #
  # == Key Columns ==
  # task_key: string.
  # started_at: datetime.
  # completed_at: datetime (nullable).
  # status: string.
  # error_message: text (nullable).
  # duration_ms: integer (nullable).

  validates :task_key, presence: true
  validates :started_at, presence: true
  validates :status, presence: true, inclusion: { in: %w[running success error] }

  scope :for_task, ->(key) { where(task_key: key).order(started_at: :desc) }
  scope :recent, -> { where("started_at >= ?", 7.days.ago) }
  scope :successful, -> { where(status: "success") }
  scope :failed, -> { where(status: "error") }

  def self.last_run(task_key)
    for_task(task_key).first
  end

  def self.cleanup_old!(retention: 30.days)
    where("created_at < ?", retention.ago).delete_all
  end
end
