# frozen_string_literal: true

require "json"

# Loads commentary article fixtures from JSON files and creates records
# in the test database. Used by commentary eval tests to populate test
# databases with realistic article content without touching dev DB.
class CommentaryFixtureLoader
  class << self
    def load(fixture_name)
      fixture_path = Rails.root.join("test/evals/fixtures/#{fixture_name}.json")
      raise "Fixture not found: #{fixture_path}" unless File.exist?(fixture_path)

      data = JSON.parse(File.read(fixture_path))
      new(data).load!
    end
  end

  def initialize(data)
    @data = data
  end

  def load!
    pub_data = @data["publication"]
    src_data = @data["content_source"]

    # Create publication if needed
    if pub_data
      pub = Publication.find_by(id: pub_data["id"]) || Publication.find_by(slug: pub_data["slug"])
      unless pub
        pub = Publication.new
        pub_data.each { |k, v| pub[k] = v if pub.has_attribute?(k) }
        pub.source_type ||= "firecrawl"
        pub.save!(validate: false)
      end
      # Point source to the existing publication (ID may differ from fixture)
      src_data["publication_id"] = pub.id
    end

    # Create content source if not already present
    source = ContentSource.find_by(id: src_data["id"])
    unless source
      source = ContentSource.new
      src_data.each do |k, v|
        next if k == "metadata" # handle separately
        source[k] = v if source.has_attribute?(k)
      end
      source.metadata = src_data["metadata"] if src_data["metadata"]
      source.save!(validate: false)
    end

    source
  end
end
