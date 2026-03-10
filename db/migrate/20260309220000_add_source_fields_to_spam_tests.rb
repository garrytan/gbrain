class AddSourceFieldsToSpamTests < ActiveRecord::Migration[8.1]
  def change
    add_column :spam_tests, :rendered_html, :text
  end
end
