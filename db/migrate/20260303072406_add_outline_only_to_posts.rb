class AddOutlineOnlyToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :outline_only, :boolean, default: false, null: false
  end
end
