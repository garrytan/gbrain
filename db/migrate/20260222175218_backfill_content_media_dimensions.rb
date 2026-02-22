# Backfill width/height for AI-generated images that were created before
# ImageGenerationService started setting dimensions in metadata.
# All AI-generated images use GPT Image 1 at 1536x1024.
class BackfillContentMediaDimensions < ActiveRecord::Migration[8.1]
  def up
    execute <<~SQL
      UPDATE content_media
      SET metadata = metadata || '{"width": 1536, "height": 1024}'::jsonb
      WHERE metadata @> '{"source": "ai_generated"}'::jsonb
        AND NOT (metadata ? 'width')
    SQL
  end

  def down
    # No-op: removing dimensions would be lossy and harmless to keep
  end
end
