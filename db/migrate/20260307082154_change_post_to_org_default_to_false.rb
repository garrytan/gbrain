class ChangePostToOrgDefaultToFalse < ActiveRecord::Migration[8.1]
  def change
    change_column_default :x_threads, :post_to_org, from: true, to: false
  end
end
