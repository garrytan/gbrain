# Move party onto Candidacy so per-race edits live in one place.
#
# Person.party stays for now — it's read by Incumbent / Meeting / Office /
# candidate detail views that don't go through Candidacy. The importer
# dual-writes during the transition; readers prefer candidacy.party and
# fall back to person.party.
class AddPartyToCandidacies < ActiveRecord::Migration[8.0]
  def up
    add_column :candidacies, :party, :string

    # Backfill from people.party so existing rows render correctly without
    # the fallback path.
    execute(<<~SQL)
      UPDATE candidacies
      SET party = people.party
      FROM people
      WHERE candidacies.person_id = people.id
        AND candidacies.party IS NULL
        AND people.party IS NOT NULL
    SQL
  end

  def down
    remove_column :candidacies, :party
  end
end
