# Drops the `(election_id, identifier)` unique index on ballot_measures.
#
# The constraint forbade two ballot measures with the same identifier
# (e.g. "Measure A") within a single Election. That's wrong for
# multi-jurisdiction California ballots — every county independently
# uses letters A-Z, so a June 2026 California Primary election can
# legitimately contain SF Prop A, San Mateo Measure A, and Santa Clara
# Measure A side-by-side.
#
# Uniqueness within a jurisdiction is now enforced by the
# `(election_id, slug)` unique index added in 20260506102656 — slug
# carries the jurisdiction prefix and is stable, so the importer's
# upsert key still works correctly. We simply drop the over-broad
# identifier-based constraint.
class DropBallotMeasuresElectionIdentifierUniqueIndex < ActiveRecord::Migration[8.1]
  def up
    if index_exists?(:ballot_measures, [:election_id, :identifier], name: "idx_ballot_measures_election_identifier")
      remove_index :ballot_measures, name: "idx_ballot_measures_election_identifier"
    end
  end

  def down
    add_index :ballot_measures, [:election_id, :identifier], unique: true, name: "idx_ballot_measures_election_identifier"
  end
end
