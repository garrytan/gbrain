class AddGarrylistWorthyToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_column :content_sources, :garrylist_worthy, :boolean
    add_index :content_sources, :garrylist_worthy, where: "garrylist_worthy = true"
  end
end
