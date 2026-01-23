class CreatePoliticalGroups < ActiveRecord::Migration[8.0]
  def change
    create_table :political_groups do |t|
      t.string :name, null: false
      t.string :slug, null: false
      t.text :description
      t.text :mission_statement

      t.jsonb :core_issues, default: []       # ['housing', 'public_safety']
      t.jsonb :policy_positions, default: {}  # {issue: stance}
      t.vector :profile_embedding, limit: 1536

      t.string :website_url
      t.string :membership_url
      t.string :region                        # 'sf', 'bay_area', 'california', 'national'
      t.string :group_type                    # 'advocacy', 'pac', 'nonprofit', 'party_club'
      t.boolean :active, default: true

      t.timestamps
    end

    add_index :political_groups, :slug, unique: true
    add_index :political_groups, :region
    add_index :political_groups, :active
    add_index :political_groups, :profile_embedding, using: :hnsw, opclass: :vector_cosine_ops
  end
end
