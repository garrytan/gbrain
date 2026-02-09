class AddEvaluationDataToMemberships < ActiveRecord::Migration[8.1]
  def change
    add_column :memberships, :evaluation_data, :jsonb, default: {}
  end
end
