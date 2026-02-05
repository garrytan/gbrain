class AddAvgTimeOnPageAllTimeToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :avg_time_on_page, :float
  end
end
