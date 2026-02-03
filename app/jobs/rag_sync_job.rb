class RagSyncJob < ApplicationJob
  queue_as :low

  def perform
    Rails.logger.info "[RagSyncJob] Starting daily RAG sync..."

    # Load rake tasks if not already loaded
    Rails.application.load_tasks unless Rake::Task.task_defined?("rag:sync")

    # Invoke the sync task
    Rake::Task["rag:sync"].reenable
    Rake::Task["rag:sync"].invoke

    Rails.logger.info "[RagSyncJob] RAG sync complete!"
  end
end
