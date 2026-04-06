class ExtendMeetingsAndAddCivicAlerts < ActiveRecord::Migration[8.1]
  def change
    # Office: meeting ingestion config (Granicus view_id, URL patterns, etc.)
    add_column :offices, :meeting_ingestion_sources, :jsonb, default: {}

    # Meeting: document tracking (agenda already has content_source_id, add minutes + transcript)
    add_column :meetings, :minutes_url, :string
    add_reference :meetings, :minutes_content_source,
      foreign_key: { to_table: :content_sources }, null: true
    add_reference :meetings, :transcript_content_source,
      foreign_key: { to_table: :content_sources }, null: true

    # CivicAlert: proactive, time-bound actionable items from upcoming agendas
    create_table :civic_alerts do |t|
      t.references :meeting, foreign_key: true, null: false
      t.references :meeting_agenda_item, foreign_key: true, null: true
      t.references :channel, foreign_key: true, null: true
      t.string :headline, null: false
      t.text :summary
      t.integer :score
      t.jsonb :metadata, default: {}
      t.boolean :dismissed, default: false
      t.timestamps
    end

    # Seed commission/committee Offices for SF
    reversible do |dir|
      dir.up do
        sf = Jurisdiction.find_by(code: "ocd-division/country:us/state:ca/place:san_francisco")
        next unless sf # skip if jurisdiction doesn't exist (e.g., fresh test DB)

        [
          { title: "Planning Commission", slug: "sf-planning-commission", level: "municipal",
            meeting_ingestion_sources: { transcript: { type: "granicus", view_id: 20, base_url: "https://sanfrancisco.granicus.com" } } },
          { title: "Police Commission", slug: "sf-police-commission", level: "municipal",
            meeting_ingestion_sources: { transcript: { type: "granicus", view_id: 21, base_url: "https://sanfrancisco.granicus.com" } } },
          { title: "Budget and Finance Committee", slug: "sf-budget-finance", level: "municipal",
            meeting_ingestion_sources: { transcript: { type: "granicus", view_id: 7, base_url: "https://sanfrancisco.granicus.com" } } },
          { title: "Land Use and Transportation Committee", slug: "sf-land-use", level: "municipal",
            meeting_ingestion_sources: { transcript: { type: "granicus", view_id: 177, base_url: "https://sanfrancisco.granicus.com" } } },
          { title: "Rules Committee", slug: "sf-rules-committee", level: "municipal",
            meeting_ingestion_sources: { transcript: { type: "granicus", view_id: 13, base_url: "https://sanfrancisco.granicus.com" } } },
          { title: "Government Audit and Oversight Committee", slug: "sf-govt-audit", level: "municipal",
            meeting_ingestion_sources: { transcript: { type: "granicus", view_id: 11, base_url: "https://sanfrancisco.granicus.com" } } },
        ].each do |attrs|
          sources = attrs.delete(:meeting_ingestion_sources)
          Office.find_or_create_by!(slug: attrs[:slug]) do |o|
            o.assign_attributes(attrs.merge(jurisdiction: sf, meeting_ingestion_sources: sources))
          end
        end

        # Update existing BOS office
        if (bos = Office.find_by(slug: "sf-board-of-supervisors"))
          bos.update!(meeting_ingestion_sources: { transcript: { type: "granicus", view_id: 10, base_url: "https://sanfrancisco.granicus.com" } })
        end
      end
    end
  end
end
