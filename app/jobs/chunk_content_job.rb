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
  self.priority = Priority::Pipeline

  def proctitle_description
    model_class, record_id = arguments
    "ChunkContentJob(#{model_class}##{record_id})"
  end

  def perform(model_class, record_id)
    source = model_class.constantize.find_by(id: record_id)

    # Skip if record was deleted
    unless source
      rag_debug "#{model_class}##{record_id} not found (record deleted)"
      return
    end

    # Blog posts are handled by BlogPostRagService (they have special chunking)
    if source.respond_to?(:blog_post?) && source.blog_post?
      rag_debug "#{model_class}##{record_id} is blog_post, skipping (handled by BlogPostRagService)"
      return
    end

    rag_debug "#{model_class}##{record_id} state: worthy=#{source.respond_to?(:garrylist_worthy?) ? source.garrylist_worthy? : 'N/A'} raw_content=#{source.raw_content.present?} chunks=#{source.content_chunks.count} content_hash=#{source.content_hash.present?}"

    if source.respond_to?(:garrylist_worthy?) && source.garrylist_worthy? && source.raw_content.present?
      # Always call ingest — content_hash inside handles skip-if-unchanged
      rag_debug "#{model_class}##{record_id} calling ContentIngestionService#ingest"
      ContentIngestionService.new(source).ingest
    else
      # Remove chunks if no longer worthy or no content
      if source.content_chunks.any?
        count = source.content_chunks.count
        source.content_chunks.destroy_all
        source.update_column(:last_embedded_at, nil) if source.last_embedded_at.present?
        rag_debug "#{model_class}##{record_id} removed #{count} chunks (not worthy or no content)"
      else
        rag_debug "#{model_class}##{record_id} no action needed (not worthy/no content, no chunks)"
      end
    end
  rescue => e
    Rails.logger.error("[ChunkContentJob] Failed for #{model_class}##{record_id}: #{e.class}: #{e.message}")
    Rails.logger.error(e.backtrace.first(5).join("\n")) if e.backtrace
    raise # Re-raise so job can be retried by Solid Queue
  end

  private

  def rag_debug(msg)
    return unless ENV["RAG_DEBUG"]
    Rails.logger.info("[ChunkContentJob] #{msg}")
  end
end
