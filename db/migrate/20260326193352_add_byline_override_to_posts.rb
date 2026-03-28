class AddBylineOverrideToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :byline_override, :string
  end
end
