class AddBallotpediaUrlToPeopleAndRaces < ActiveRecord::Migration[8.0]
  def change
    add_column :people, :ballotpedia_url, :string
    add_column :races, :ballotpedia_url, :string
  end
end
