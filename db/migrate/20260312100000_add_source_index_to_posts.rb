class AddSourceIndexToPosts < ActiveRecord::Migration[8.0]
  def change
    add_column :posts, :source_index, :jsonb, default: []
  end
end
