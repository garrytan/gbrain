class RenamePoliticalGroupsToOrganizations < ActiveRecord::Migration[8.0]
  def change
    # Rename the main table
    rename_table :political_groups, :organizations

    # Add affinity score column
    add_column :organizations, :gl_affinity_score, :integer, default: 0
    add_index :organizations, :gl_affinity_score

    # Rename the join table
    rename_table :user_group_matches, :user_organization_matches

    # Rename the foreign key column
    rename_column :user_organization_matches, :political_group_id, :organization_id

    # The unique index on [user_id, political_group_id] was automatically renamed when
    # the table was renamed. Now we need to update it to reference the renamed column.
    # Remove the old index (which has been renamed to use the new table name)
    # and create a new one with the correct column name.
    reversible do |dir|
      dir.up do
        # After table rename, Rails renames the index to use new table name
        # Check if the index exists with either naming pattern
        if index_exists?(:user_organization_matches, [:user_id, :political_group_id], name: :index_user_organization_matches_on_user_id_and_political_group_id)
          remove_index :user_organization_matches, name: :index_user_organization_matches_on_user_id_and_political_group_id
        elsif index_exists?(:user_organization_matches, [:user_id, :organization_id], name: :index_user_organization_matches_on_user_id_and_organization_id)
          # Index already exists with correct name, nothing to do
        elsif index_exists?(:user_organization_matches, [:user_id, :organization_id])
          # Index exists but with auto-generated name, nothing to do
        else
          # No unique index exists, will create below
        end

        # Create the new unique index if it doesn't exist
        unless index_exists?(:user_organization_matches, [:user_id, :organization_id], unique: true)
          add_index :user_organization_matches, [:user_id, :organization_id], unique: true
        end
      end

      dir.down do
        if index_exists?(:user_organization_matches, [:user_id, :organization_id])
          remove_index :user_organization_matches, [:user_id, :organization_id]
        end
        add_index :user_organization_matches, [:user_id, :political_group_id], unique: true
      end
    end
  end
end
