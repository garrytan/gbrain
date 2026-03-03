class AddAnalysisFieldsToContentMedia < ActiveRecord::Migration[8.0]
  def change
    add_column :content_media, :analysis_completed_at, :datetime
    add_column :content_media, :research_instructions, :text

    add_reference :processing_runs, :content_source, foreign_key: true, null: true
  end
end
