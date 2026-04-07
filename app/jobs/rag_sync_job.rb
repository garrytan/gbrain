class RagSyncJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "rag-sync-daily"
  CRON_MONITOR_INTERVAL = 1440 # 24 hours

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    Rails.logger.info "[RagSyncJob] Starting daily RAG sync..."

    # Load rake tasks if not already loaded
    Rails.application.load_tasks unless Rake::Task.task_defined?("rag:sync")

    # Invoke the sync task
    Rake::Task["rag:sync"].reenable
    Rake::Task["rag:sync"].invoke

    Rails.logger.info "[RagSyncJob] RAG sync complete!"
  end
end
