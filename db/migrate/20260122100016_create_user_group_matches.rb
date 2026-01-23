class CreateUserGroupMatches < ActiveRecord::Migration[8.0]
  def change
    create_table :user_group_matches do |t|
      t.references :user, null: false, foreign_key: true
      t.references :political_group, null: false, foreign_key: true

      t.decimal :match_score, precision: 5, scale: 4
      t.text :match_reasoning
      t.jsonb :matching_issues, default: []
      t.string :status, default: 'suggested'  # suggested, interested, dismissed, joined

      t.timestamps
    end

    add_index :user_group_matches, [:user_id, :political_group_id], unique: true
    add_index :user_group_matches, [:user_id, :status]
    add_index :user_group_matches, [:user_id, :match_score]
  end
end
