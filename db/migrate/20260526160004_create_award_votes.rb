class CreateAwardVotes < ActiveRecord::Migration[8.0]
  def change
    create_table :award_votes do |t|
      t.references :user, null: false, foreign_key: true
      t.references :award_category, null: false, foreign_key: true
      t.references :award_nominee, null: false, foreign_key: true
      t.timestamps
    end

    add_index :award_votes, [:user_id, :award_category_id], unique: true
    add_index :award_votes, :award_nominee_id, name: "index_award_votes_on_nominee", if_not_exists: true
  end
end
