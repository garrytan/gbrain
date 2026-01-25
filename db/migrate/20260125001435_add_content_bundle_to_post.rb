class AddContentBundleToPost < ActiveRecord::Migration[8.1]
  def change
    add_reference :posts, :content_bundle, null: true, foreign_key: true
  end
end
