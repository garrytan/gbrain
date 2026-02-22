class AddChannelToNewsScans < ActiveRecord::Migration[8.1]
  def change
    add_reference :news_scans, :channel, null: true, foreign_key: true
  end
end
