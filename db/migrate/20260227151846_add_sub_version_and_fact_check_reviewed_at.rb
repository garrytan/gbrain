class AddSubVersionAndFactCheckReviewedAt < ActiveRecord::Migration[8.1]
  def change
    # Sub-version for fact-check corrections (v2.1, v2.2, etc.)
    add_column :post_versions, :sub_version, :integer, default: 0, null: false

    # Swap unique index to include sub_version
    remove_index :post_versions, [:post_id, :version_number], unique: true
    add_index :post_versions, [:post_id, :version_number, :sub_version],
              unique: true, name: "index_post_versions_on_post_version_sub"

    # Track when fact-check was reviewed by admin
    add_column :posts, :fact_check_reviewed_at, :datetime
  end
end
