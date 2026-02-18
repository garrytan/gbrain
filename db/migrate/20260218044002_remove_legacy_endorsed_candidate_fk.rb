class RemoveLegacyEndorsedCandidateFk < ActiveRecord::Migration[8.1]
  def change
    remove_foreign_key :races, column: :gl_endorsed_candidate_id, if_exists: true
    remove_index :races, :gl_endorsed_candidate_id, if_exists: true
    remove_column :races, :gl_endorsed_candidate_id, :bigint
  end
end
