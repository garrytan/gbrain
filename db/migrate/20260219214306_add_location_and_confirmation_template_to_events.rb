class AddLocationAndConfirmationTemplateToEvents < ActiveRecord::Migration[8.1]
  def change
    add_column :events, :location, :string
    add_column :events, :confirmation_subject, :string
    add_column :events, :confirmation_body, :text
  end
end
