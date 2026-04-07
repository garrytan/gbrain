# Chunks extracted text from ContentMedia for RAG search.
#
# Thin wrapper around ContentMediaIndexer.index_one, queued via BulkJob
# by rag:sync to throttle embedding API calls on the bulk queue.
#
# Triggered by: rag:sync Step 4 (daily cron)
# Queue: low (direct), bulk (when wrapped in BulkJob)
#
class ChunkMediaJob < ApplicationJob
  self.priority = Priority::Pipeline

  def proctitle_description
    "ChunkMediaJob(##{arguments.first})"
  end

  def perform(media_id)
    media = ContentMedia.find_by(id: media_id)
    return unless media

    ContentMediaIndexer.new.index_one(media)
  rescue => e
    Rails.logger.error("[ChunkMediaJob] Failed for ContentMedia##{media_id}: #{e.message}")
    raise
  end
end
