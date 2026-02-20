class CreateActionGroups < ActiveRecord::Migration[8.1]
  def change
    create_table :action_groups do |t|
      t.string :name, null: false
      t.text :description
      t.text :join_info
      t.string :emoji
      t.integer :position, default: 0, null: false
      t.boolean :is_active, default: true, null: false

      t.timestamps
    end
  end
end
