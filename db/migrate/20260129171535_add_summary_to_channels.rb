class AddSummaryToChannels < ActiveRecord::Migration[8.1]
  def change
    add_column :channels, :summary, :text
  end
end
