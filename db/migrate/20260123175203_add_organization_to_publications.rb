class AddOrganizationToPublications < ActiveRecord::Migration[8.1]
  def change
    add_reference :publications, :organization, null: true, foreign_key: true
  end
end
