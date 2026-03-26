class CreateActionGroupTopics < ActiveRecord::Migration[8.1]
  def change
    create_table :action_group_topics do |t|
      t.references :action_group, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.string :title, null: false
      t.text :description
      t.integer :upvotes_count, default: 0, null: false

      t.timestamps
    end
  end
end
