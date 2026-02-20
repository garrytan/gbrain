class AddAdminFieldsToStories < ActiveRecord::Migration[8.0]
  def change
    add_column :stories, :revision_instructions, :text
    add_reference :stories, :representative_post, foreign_key: { to_table: :posts }, null: true
  end
end
