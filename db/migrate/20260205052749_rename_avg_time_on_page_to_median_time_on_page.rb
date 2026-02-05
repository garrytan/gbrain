class RenameAvgTimeOnPageToMedianTimeOnPage < ActiveRecord::Migration[8.1]
  def change
    rename_column :posts, :avg_time_on_page, :median_time_on_page
    rename_column :posts, :avg_time_on_page_7d, :median_time_on_page_7d
  end
end
