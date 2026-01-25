class AddDisplayDateToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :display_date, :datetime
  end
end
