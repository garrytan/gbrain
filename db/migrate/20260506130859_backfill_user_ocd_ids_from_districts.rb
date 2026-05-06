class BackfillUserOcdIdsFromDistricts < ActiveRecord::Migration[8.1]
  disable_ddl_transaction!

  # Users saved before the ocd_ids text[] column was wired up have empty
  # ocd_ids but populated districts JSONB. Derive OCD IDs from the saved
  # districts so Race.for_user_ballot / BallotMeasure.for_user_ballot can
  # match by OCD ID instead of falling through to the legacy matcher
  # (which silently over-broadens the ballot for SF voters because
  # DISTRICT_KEY_MAP is missing the sf_supervisor key). No Cicero calls.
  def up
    scope = User
      .where("array_length(ocd_ids, 1) IS NULL")
      .where.not(districts: nil)
      .where.not(districts: {})

    total = scope.count
    say "Backfilling ocd_ids for #{total} users with saved districts"

    updated = 0
    skipped = 0
    scope.find_each(batch_size: 500) do |user|
      derived = OcdIdBuilder.from_cicero_districts(
        user.districts,
        city:   user.city,
        state:  user.state,
        county: user.county
      )
      if derived.any?
        user.update_column(:ocd_ids, derived)
        updated += 1
      else
        skipped += 1
      end
    end

    say "Updated #{updated} users (skipped #{skipped} with no derivable OCD IDs)"
  end

  def down
    # No-op. The ocd_ids array may have been populated by other code paths
    # (Cicero) since this migration ran, so blanket-clearing would lose data.
  end
end
