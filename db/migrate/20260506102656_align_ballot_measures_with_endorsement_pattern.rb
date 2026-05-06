# Aligns BallotMeasure with the partner-org endorsement pattern that races/
# candidacies adopted in PR #970:
#
#   - Add `summary` (the AI-injected paragraph)
#   - Add `slug` + unique (election_id, slug) for upsert
#   - Add `endorsements` jsonb — same shape as candidacies.endorsements:
#       [{org_id, org_name, position: "yes"|"no", source_url, note}]
#   - Drop the GL position system (gl_position, gl_reasoning) — measures
#     now show partner-org positions only, like candidates show partner-
#     org endorsements.
#   - Drop plain_english_summary — replaced by `summary`.
#   - Drop supporters / opponents — unused jsonb columns.
class AlignBallotMeasuresWithEndorsementPattern < ActiveRecord::Migration[8.0]
  def up
    add_column :ballot_measures, :summary, :text
    add_column :ballot_measures, :slug, :string
    add_column :ballot_measures, :endorsements, :jsonb, default: []
    add_index  :ballot_measures, [:election_id, :slug], unique: true

    remove_column :ballot_measures, :gl_position,            :integer
    remove_column :ballot_measures, :gl_reasoning,           :text
    remove_column :ballot_measures, :plain_english_summary,  :text
    remove_column :ballot_measures, :supporters,             :jsonb
    remove_column :ballot_measures, :opponents,              :jsonb
  end

  def down
    add_column :ballot_measures, :gl_position,           :integer
    add_column :ballot_measures, :gl_reasoning,          :text
    add_column :ballot_measures, :plain_english_summary, :text
    add_column :ballot_measures, :supporters,            :jsonb, default: []
    add_column :ballot_measures, :opponents,             :jsonb, default: []

    remove_index  :ballot_measures, [:election_id, :slug]
    remove_column :ballot_measures, :endorsements
    remove_column :ballot_measures, :slug
    remove_column :ballot_measures, :summary
  end
end
