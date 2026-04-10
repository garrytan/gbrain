# Cleanup: remove candidacies incorrectly merged onto verified SF races
# by the election dedup service on 2026-04-10.
#
# Root cause: Race#dedup_key didn't include jurisdiction, so "Board of
# Supervisors District 2" in Riverside/Bakersfield/Mariposa was treated as
# a duplicate of the SF race. The dedup merged their candidacies onto the
# verified SF race, polluting it with 43-45 wrong candidates per race.
#
# This migration deletes candidacies created on April 10 (after 10:00 UTC)
# on the two affected verified SF races (356, 357). The discovery pipeline
# will recreate the correct candidacies on separate, per-jurisdiction races.
class CleanupCrossJurisdictionDedupCandidates < ActiveRecord::Migration[8.0]
  def up
    bad_cutoff = Time.utc(2026, 4, 10, 10, 0, 0)

    # Only clean up the two verified races that had wrong candidates merged in.
    # Unverified races are not user-visible and will be recreated by discovery.
    # Production election ID — no-op on other databases by design.
    # Hardcode the two known affected race IDs rather than a LIKE query,
    # to avoid accidentally deleting candidacies from other verified SF races.
    affected_race_ids = [356, 357].select { |id| Race.where(id: id, verified: true, election_id: 34).exists? }

    return if affected_race_ids.empty?

    bad_candidacies = Candidacy.where(race_id: affected_race_ids)
                               .where("created_at >= ?", bad_cutoff)

    count = bad_candidacies.count
    say "Deleting #{count} incorrectly merged candidacies from #{affected_race_ids.size} verified SF races"
    bad_candidacies.delete_all

    # Clear stale dedup metadata so the next dedup run starts clean
    Election.where(id: 34).update_all(
      "metadata = metadata - 'last_dedup'"
    )

    say "Done. Cleared last_dedup metadata from election 34."
  end

  def down
    # Cannot reverse — the bad candidacies were data errors, not intentional records.
    # Re-running the discovery pipeline will recreate correct candidacies.
    say "Irreversible: bad candidacies were data errors from cross-jurisdiction dedup merge"
  end
end
