class MoveEnrichmentFieldsToCandidacies < ActiveRecord::Migration[8.0]
  def up
    # Add enrichment columns to candidacies
    add_column :candidacies, :bio, :text
    add_column :candidacies, :photo_url, :string
    add_column :candidacies, :social_links, :jsonb, default: {}
    add_column :candidacies, :education, :jsonb, default: []
    add_column :candidacies, :previous_offices, :jsonb, default: []
    add_column :candidacies, :ballotpedia_url, :string
    add_column :candidacies, :vote_smart_id, :integer
    add_column :candidacies, :vote_smart_data, :jsonb, default: {}
    add_column :candidacies, :data_sources, :jsonb, default: {}

    # Copy enrichment data from people to their candidacies
    execute <<~SQL
      UPDATE candidacies
      SET
        bio = people.bio,
        photo_url = people.photo_url,
        social_links = people.social_links,
        previous_offices = people.previous_offices,
        ballotpedia_url = people.ballotpedia_url,
        vote_smart_id = people.vote_smart_id,
        vote_smart_data = people.interest_group_ratings,
        data_sources = people.data_sources
      FROM people
      WHERE candidacies.person_id = people.id
        AND (
          people.bio IS NOT NULL
          OR people.photo_url IS NOT NULL
          OR people.ballotpedia_url IS NOT NULL
          OR people.vote_smart_id IS NOT NULL
          OR people.social_links != '{}'::jsonb
          OR people.interest_group_ratings != '{}'::jsonb
        )
    SQL
  end

  def down
    remove_column :candidacies, :bio
    remove_column :candidacies, :photo_url
    remove_column :candidacies, :social_links
    remove_column :candidacies, :education
    remove_column :candidacies, :previous_offices
    remove_column :candidacies, :ballotpedia_url
    remove_column :candidacies, :vote_smart_id
    remove_column :candidacies, :vote_smart_data
    remove_column :candidacies, :data_sources
  end
end
