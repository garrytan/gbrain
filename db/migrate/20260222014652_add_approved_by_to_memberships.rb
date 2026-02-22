class AddApprovedByToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_reference :memberships, :approved_by, foreign_key: { to_table: :users }, null: true
  end
end
