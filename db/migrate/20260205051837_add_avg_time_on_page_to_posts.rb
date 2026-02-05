class AddAvgTimeOnPageToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :avg_time_on_page_7d, :float
  end
end
