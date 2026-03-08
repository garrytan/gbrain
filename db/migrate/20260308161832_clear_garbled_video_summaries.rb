class ClearGarbledVideoSummaries < ActiveRecord::Migration[8.1]
  def up
    # Clear garbled video transcript summaries caused by missing ai_readable_content
    # in the ContentSummarizer duck-type interface. These 6 ContentMedia records have
    # generated_summary containing LLM confusion like "section summaries were empty..."
    # instead of actual summaries. Clearing them allows displayable_transcript to fall
    # back to the correct extracted_text.
    execute <<~SQL
      UPDATE content_media
      SET generated_summary = NULL, updated_at = NOW()
      WHERE id IN (21126, 22111, 21499, 21562, 20828, 21950)
        AND generated_summary IS NOT NULL
    SQL
  end

  def down
    # No-op: garbled summaries are not worth restoring
  end
end
