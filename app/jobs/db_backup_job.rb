class DbBackupJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Waiting

  CRON_KEY = "db-backup-daily"
  CRON_MONITOR_INTERVAL = 1440 # 24 hours

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    service = DbBackupService.new(logger: Rails.logger)

    # Full backup — must succeed before attempting lite
    service.create_full
    Rails.logger.info "[DbBackupJob] Full backup complete!"

    # Full retention — isolated so a transient S3 error doesn't block lite backup
    begin
      service.apply_retention(prefix: DbBackupService::FULL_PREFIX.call)
    rescue => e
      Rails.logger.error "[DbBackupJob] Full retention failed (backup is safe): #{e.full_message}"
    end

    # Lite backup — failure is logged but does not raise
    begin
      service.create_lite
      service.apply_retention(prefix: DbBackupService::LITE_PREFIX.call)
      Rails.logger.info "[DbBackupJob] Lite backup complete!"
    rescue => e
      Rails.logger.error "[DbBackupJob] Lite backup failed (full backup is safe): #{e.full_message}"
    end
  end
end
