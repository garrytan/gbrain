# frozen_string_literal: true

class AddTranscriptSegmentsToContentMedia < ActiveRecord::Migration[8.0]
  def change
    add_column :content_media, :transcript_segments, :jsonb
    # Format: [{"text": "Hello world", "start": 0.0, "end": 2.5}, ...]
    # Kept alongside extracted_text (plain string) for backward compat with RAG, search, post gen.
  end
end
