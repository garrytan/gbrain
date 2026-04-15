# Cleanup: delete unverified discovery races + out-of-window elections + orphaned offices.
#
# 75% of pending races on prod (500 of 666) had data quality bugs from the
# discovery pipeline: "Sj" jurisdictions, raw (ca_*) codes in names, county
# offices collapsed to state-level OCD, "District N District N" doubling,
# plus ~50 garbage elections scraped from historical Ballotpedia pages.
#
# The pipeline fixes in this PR (Commits 1-6) prevent future contamination.
# This migration cleans up the existing mess by deleting:
#   1. All unverified (pending) races + their candidacies
#   2. All elections outside the current 2-year window (cascade-deletes remaining races)
#   3. Orphaned Office records with no remaining races
#
# SAFETY RAILS:
#   - Explicit assertion that no verified-race candidacies could be affected
#   - Guard on verified-race count (aborts if anything looks wrong)
#   - Runs `say` output with counts for each deletion group
#
# RECOVERY: discovery pipeline will recreate clean records on next run.
# Verified races (user-facing) are untouched.
class CleanupPendingDiscoveryContamination < ActiveRecord::Migration[8.0]
  def up
    current_year = Date.current.year

    # ── Guardrail: verified races must not be affected ──
    verified_count_before = Race.where(verified: true).count
    say "Verified races present (untouched target): #{verified_count_before}"

    # Double-check: no verified-race candidacies appear in the unverified set.
    # Should always be 0 by construction; the assertion makes it explicit.
    bad_races_scope = Race.where(verified: [false, nil])
    risky_candidacy_count = Candidacy
      .joins(:race)
      .where(races: { verified: true })
      .where(race_id: bad_races_scope.select(:id))
      .count
    if risky_candidacy_count > 0
      raise "SAFETY ABORT: #{risky_candidacy_count} verified-race candidacies " \
            "would be affected by unverified-race cleanup. Aborting."
    end

    # ── Race dependent-association inventory (auditing delete_all safety) ──
    # Race has `dependent: :destroy` associations that `delete_all` skips, plus
    # FKs from other tables that delete_all would trip. Handle each explicitly:
    #
    #   - candidacies         — has FK to races; deleted explicitly below
    #   - candidates          — has FK to races; effectively dead (0 rows on prod)
    #                           but cleaned explicitly for safety
    #   - race_change_alerts  — has FK to races; cleaned explicitly for safety
    #                           (0 rows on prod for pending races as of 2026-04-14)
    #
    # If new `dependent:` or FK references are added to Race later, update this
    # inventory and add explicit cleanup.

    bad_race_ids_sql = bad_races_scope.select(:id)

    # ── Step 1: delete unverified candidacies + candidates + race_change_alerts, then races ──
    bad_race_count = bad_races_scope.count
    bad_cand_count = Candidacy.where(race_id: bad_races_scope.select(:id)).count
    election_spread = bad_races_scope.distinct.count(:election_id)

    say "Will delete #{bad_race_count} unverified races across #{election_spread} elections"
    say "  → with #{bad_cand_count} candidacies attached"

    deleted_cands = Candidacy.where(race_id: bad_race_ids_sql).delete_all

    # Use connection.table_exists? + raw SQL instead of `defined?(Candidate)`.
    # Zeitwerk lazy-loads constants in migrations, so `defined?` can silently
    # return nil for classes that genuinely exist, skipping cleanup and then
    # tripping an FK violation on the races.delete_all below. Raw SQL is
    # unambiguous and doesn't depend on constant autoloading.
    bad_race_ids_subquery = bad_race_ids_sql.to_sql

    deleted_legacy_candidates = 0
    if connection.table_exists?("candidates")
      deleted_legacy_candidates = connection.execute(
        "DELETE FROM candidates WHERE race_id IN (#{bad_race_ids_subquery})"
      ).cmd_tuples
    end

    deleted_alerts = 0
    if connection.table_exists?("race_change_alerts")
      deleted_alerts = connection.execute(
        "DELETE FROM race_change_alerts WHERE race_id IN (#{bad_race_ids_subquery})"
      ).cmd_tuples
    end

    deleted_races = bad_races_scope.delete_all
    say "Deleted #{deleted_cands} candidacies, #{deleted_legacy_candidates} legacy candidates, " \
        "#{deleted_alerts} race_change_alerts, and #{deleted_races} unverified races"

    # ── Step 2: delete out-of-window elections ──
    # Window: current year and next year only. Anything else is pipeline garbage.
    # Load the scope once into memory so the count, log loop, and destroy all
    # operate on the same snapshot without re-querying.
    out_of_window_list = Election.where(
      "EXTRACT(YEAR FROM date) NOT BETWEEN ? AND ?",
      current_year, current_year + 1
    ).to_a

    say "Will delete #{out_of_window_list.size} out-of-window elections:"
    out_of_window_list.each do |e|
      say "  → #{e.name} (#{e.date}) — #{e.races.count} remaining races"
    end

    # destroy_all triggers :dependent callbacks so any lingering race/measure
    # data attached to those elections also goes away.
    out_of_window_list.each(&:destroy)
    say "Deleted #{out_of_window_list.size} out-of-window elections"

    # ── Step 3: orphaned offices (no races, meetings, or incumbents) ──
    # Must exclude offices that still have meetings or incumbents attached —
    # those are government-meeting-tracking data, separate from election discovery.
    orphaned = Office
      .left_joins(:races, :meetings, :incumbents)
      .where(races: { id: nil }, meetings: { id: nil }, incumbents: { id: nil })
    orphan_count = orphaned.count
    say "Will delete #{orphan_count} orphaned offices (no races, meetings, or incumbents)"

    deleted_offices = orphaned.delete_all
    say "Deleted #{deleted_offices} orphaned offices"

    # ── Post-condition: verified races still untouched ──
    verified_count_after = Race.where(verified: true).count
    if verified_count_before != verified_count_after
      raise "SAFETY ABORT: verified race count changed from " \
            "#{verified_count_before} to #{verified_count_after}"
    end
    say "Verified races after cleanup: #{verified_count_after} (unchanged — safe)"
  end

  def down
    raise ActiveRecord::IrreversibleMigration,
          "Cleanup of discovery pipeline contamination — recover by re-running discovery pipeline"
  end
end
