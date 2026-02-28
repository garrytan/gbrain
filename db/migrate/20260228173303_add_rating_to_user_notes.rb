class AddRatingToUserNotes < ActiveRecord::Migration[8.1]
  def change
    add_column :user_notes, :rating, :integer
  end
end
