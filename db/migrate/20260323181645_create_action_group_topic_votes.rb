class CreateActionGroupTopicVotes < ActiveRecord::Migration[8.1]
  def change
    create_table :action_group_topic_votes do |t|
      t.references :action_group_topic, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true

      t.timestamps
    end

    add_index :action_group_topic_votes, [:action_group_topic_id, :user_id], unique: true, name: "idx_topic_votes_unique"
  end
end
