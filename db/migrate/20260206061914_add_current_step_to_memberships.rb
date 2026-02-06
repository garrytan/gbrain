class AddCurrentStepToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :memberships, :current_step, :integer, default: 0
  end
end
