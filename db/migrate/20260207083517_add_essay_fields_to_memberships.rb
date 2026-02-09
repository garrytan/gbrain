class AddEssayFieldsToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :memberships, :grew_up, :text
    add_column :memberships, :civic_anger_story, :text
    add_column :memberships, :most_broken, :text
    add_column :memberships, :influential_leader, :text
  end
end
