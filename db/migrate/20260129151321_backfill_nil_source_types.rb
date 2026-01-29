class BackfillNilSourceTypes < ActiveRecord::Migration[8.0]
  def up
    # Set any nil source_types to "article" (safest default)
    execute <<-SQL
      UPDATE content_sources
      SET source_type = 'article'
      WHERE source_type IS NULL
    SQL
  end

  def down
    # Can't reliably reverse this - data was already nil
  end
end
