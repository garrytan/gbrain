class AddOcdIds < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :ocd_ids, :text, array: true, default: []
    add_column :races, :ocd_id, :string
    add_column :ballot_measures, :ocd_id, :string

    add_index :users, :ocd_ids, using: :gin
    add_index :races, :ocd_id
    add_index :ballot_measures, :ocd_id
  end
end
