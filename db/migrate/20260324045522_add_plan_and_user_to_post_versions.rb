class AddPlanAndUserToPostVersions < ActiveRecord::Migration[8.1]
  def change
    add_column :post_versions, :edit_plan, :jsonb
    add_reference :post_versions, :initiated_by_user, foreign_key: { to_table: :users }, null: true
  end
end
