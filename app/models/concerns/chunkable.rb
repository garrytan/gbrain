# Adds automatic RAG chunking to models with raw_content
#
# When included, the model will automatically queue a low-priority job
# to chunk its content for RAG search after creation/update.
#
# Requirements:
#   - Model must have `raw_content` column
#   - Model must have `content_chunks` association
#   - Model must have `last_embedded_at` column (optional, for tracking)
#
# Usage:
#   class ContentSource < ApplicationRecord
#     include Chunkable
#   end
#
# The concern checks `chunkable?` before queuing, which can be overridden
# to add model-specific conditions (e.g., only chunk when crawl_complete).
#
module Chunkable
  extend ActiveSupport::Concern

  included do
    after_commit :queue_chunking, on: [:create, :update], if: :should_queue_chunking?
  end

  # Override this in models to add custom conditions
  # Default: chunk if raw_content is present
  def chunkable?
    raw_content.present?
  end

  private

  def should_queue_chunking?
    return false unless chunkable?

    # Queue if:
    # 1. raw_content just changed, OR
    # 2. Never been chunked and has content
    saved_change_to_raw_content? || never_chunked?
  end

  def never_chunked?
    return false unless respond_to?(:last_embedded_at)
    last_embedded_at.nil? && raw_content.present?
  end

  def queue_chunking
    ChunkContentJob.perform_later(self.class.name, id)
  end
end
