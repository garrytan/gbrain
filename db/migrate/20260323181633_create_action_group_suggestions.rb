class CreateActionGroupSuggestions < ActiveRecord::Migration[8.1]
  def change
    create_table :action_group_suggestions do |t|
      t.references :user, null: false, foreign_key: true
      t.string :name, null: false
      t.text :description
      t.string :status, default: "pending", null: false

      t.timestamps
    end
  end
end
