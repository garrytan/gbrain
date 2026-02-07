# Chunks content for RAG search (unified path for all content types)
#
# Low-priority background job that handles:
#   1. Adding chunks for worthy content (via ContentIngestionService)
#   2. Removing chunks when content becomes unworthy
#
# Triggered automatically by:
#   - ContentSource.garrylist_worthy changes (via after_commit callback)
#   - Chunkable concern on create/update (when chunkable? returns true)
#
class ChunkContentJob < ApplicationJob
  queue_as :low

  def proctitle_description
    model_class, record_id = arguments
    "ChunkContentJob(#{model_class}##{record_id})"
  end

  def perform(model_class, record_id)
    source = model_class.constantize.find_by(id: record_id)

    # Skip if record was deleted
    return unless source

    # Blog posts are handled by BlogPostRagService (they have special chunking)
    return if source.respond_to?(:blog_post?) && source.blog_post?

    if source.respond_to?(:garrylist_worthy?) && source.garrylist_worthy? && source.raw_content.present?
      # Add chunks if not already present
      ContentIngestionService.new(source).ingest unless source.content_chunks.any?
    else
      # Remove chunks if no longer worthy or no content
      if source.content_chunks.any?
        source.content_chunks.destroy_all
        source.update_column(:last_embedded_at, nil) if source.last_embedded_at.present?
      end
    end
  rescue => e
    Rails.logger.error("[ChunkContentJob] Failed for #{model_class}##{record_id}: #{e.message}")
    raise # Re-raise so job can be retried by Solid Queue
  end
end
