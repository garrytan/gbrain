class AddBallotpediaUrlToPeopleAndRaces < ActiveRecord::Migration[8.1]
  def change
    add_column :people, :ballotpedia_url, :string
    add_column :races, :ballotpedia_url, :string
  end
end
