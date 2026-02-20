class AddAffinityScoreToPublications < ActiveRecord::Migration[8.0]
  def up
    add_column :publications, :affinity_score, :integer
    Publication.reset_column_information
    Publication.where(slug: "garryslist").update_all(affinity_score: 100)
  end

  def down
    remove_column :publications, :affinity_score
  end
end
