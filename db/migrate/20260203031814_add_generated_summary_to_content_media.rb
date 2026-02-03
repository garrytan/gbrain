class AddGeneratedSummaryToContentMedia < ActiveRecord::Migration[8.1]
  def change
    add_column :content_media, :generated_summary, :text
  end
end
