class AddScannedAtIndexToBlockListMatches < ActiveRecord::Migration[8.0]
  def change
    add_index :block_list_matches, :scanned_at
  end
end
