class AddYsmConfigToEvents < ActiveRecord::Migration[8.1]
  def change
    add_column :events, :ysm_group_size, :integer, default: 8
    add_column :events, :ysm_custom_instructions, :text
  end
end
