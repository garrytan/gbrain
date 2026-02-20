class AddDripTemplateFieldsToEvents < ActiveRecord::Migration[8.0]
  def change
    add_column :events, :drip_1_subject, :string
    add_column :events, :drip_1_body, :text
    add_column :events, :drip_2_subject, :string
    add_column :events, :drip_2_body, :text
    add_column :events, :drip_3_subject, :string
    add_column :events, :drip_3_body, :text
  end
end
