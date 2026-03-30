class BackfillAndRequireActionGroupTopicDescription < ActiveRecord::Migration[8.1]
  def up
    ActionGroupTopic.where(description: nil).update_all(description: "No description provided.")
    change_column_null :action_group_topics, :description, false, "No description provided."
  end

  def down
    change_column_null :action_group_topics, :description, true
  end
end
