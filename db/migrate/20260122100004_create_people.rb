class CreatePeople < ActiveRecord::Migration[8.1]
  def change
    create_table :people do |t|
      t.string :name, null: false
      t.string :slug, null: false
      t.string :party
      t.text :bio
      t.string :website
      t.string :photo_url
      t.jsonb :social_links, default: {}      # {twitter: "...", linkedin: "..."}
      t.jsonb :previous_offices, default: []  # ["SF Supervisor D6 2020-2024", ...]

      t.timestamps
    end

    add_index :people, :slug, unique: true
  end
end
