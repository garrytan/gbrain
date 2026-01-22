class AddGlEndorsedCandidateToRaces < ActiveRecord::Migration[8.1]
  def change
    add_reference :races, :gl_endorsed_candidate, null: true, foreign_key: { to_table: :candidates }
  end
end
