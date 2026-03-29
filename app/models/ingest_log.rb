class IngestLog < ApplicationRecord
  # == Data Documentation ==
  # IngestLog.
  #
  # == Key Columns ==
  # x_post_id: integer (nullable).
  # content_source_id: integer (nullable).
  # content_bundle_id: integer (nullable).
  # content_media_id: integer (nullable).
  # job_id: string (nullable).
  # thread_id: string (nullable).
  # step: string (nullable).
  # level: string (nullable).
  # message: text (nullable).
  # duration_ms: float (nullable).
  # metadata: jsonb (nullable).

  belongs_to :x_post, optional: true
  belongs_to :content_source, optional: true
  belongs_to :content_bundle, optional: true
  belongs_to :content_media, optional: true

  # Append-only: disable updates
  def readonly?
    persisted?
  end

  scope :errors, -> { where(level: "error") }
  scope :warnings, -> { where(level: "warn") }
  scope :for_job, ->(job_id) { where(job_id: job_id).order(:created_at) }
  scope :recent, -> { order(created_at: :desc) }

  # Convenience class method for logging - FAULT TOLERANT
  # Logging failure should never crash the job
  def self.log(level:, message:, step: nil, **associations)
    create!(
      level: level,
      message: message.to_s.truncate(10_000),  # Prevent huge messages
      step: step,
      job_id: associations[:job_id],
      thread_id: Thread.current.object_id.to_s,
      x_post: associations[:x_post],
      content_source: associations[:content_source],
      content_bundle: associations[:content_bundle],
      content_media: associations[:content_media],
      duration_ms: associations[:duration_ms],
      metadata: associations[:metadata] || {}
    )
  rescue => e
    # Don't let logging failure crash the job
    Rails.logger.error "[IngestLog] Failed to write log: #{e.message}"
    nil
  end

  def self.info(message, **opts)  = log(level: "info", message: message, **opts)
  def self.warn(message, **opts)  = log(level: "warn", message: message, **opts)
  def self.error(message, **opts) = log(level: "error", message: message, **opts)

  # Retention: keep logs for 30 days
  def self.cleanup_old_logs!(days: 30)
    deleted = where("created_at < ?", days.days.ago).delete_all
    Rails.logger.info "[IngestLog] Cleaned up #{deleted} logs older than #{days} days"
    deleted
  end
end
