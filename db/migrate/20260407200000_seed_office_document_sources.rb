class SeedOfficeDocumentSources < ActiveRecord::Migration[8.1]
  # Adds known document landing pages to each SF office's meeting_ingestion_sources.
  # These are the stable URLs where each body posts agendas and minutes.
  # Used by DocumentSources::* scrapers instead of Exa web search.

  DOCUMENT_SOURCES = {
    "sf-board-of-supervisors" => { "type" => "sfbos", "meetings_url" => "https://sfbos.org/meetings/full-board-meetings" },
    "sf-budget-finance" => { "type" => "sfbos", "meetings_url" => "https://sfbos.org/meetings/budget-and-finance-committee" },
    "sf-land-use" => { "type" => "sfbos", "meetings_url" => "https://sfbos.org/meetings/land-use-and-transportation-committee" },
    "sf-rules-committee" => { "type" => "sfbos", "meetings_url" => "https://sfbos.org/meetings/rules-committee" },
    "sf-govt-audit" => { "type" => "sfbos", "meetings_url" => "https://sfbos.org/meetings/government-audit-and-oversight-committee" },
    "sf-planning-commission" => { "type" => "sfplanning", "meetings_url" => "https://sfplanning.org/hearings-cpc-grid" },
    "sf-police-commission" => { "type" => "sfgov", "meetings_url" => "https://www.sf.gov/departments/police-commission/upcoming-meetings" },
  }.freeze

  def up
    DOCUMENT_SOURCES.each do |slug, config|
      office = Office.find_by(slug: slug)
      next say("  #{slug}: not found — skipping") unless office

      office.update!(meeting_ingestion_sources: office.meeting_ingestion_sources.deep_merge(
        "documents" => config
      ))
      say "  #{office.title}: documents type=#{config['type']}, url=#{config['meetings_url']}"
    end
  end

  def down
    DOCUMENT_SOURCES.each_key do |slug|
      office = Office.find_by(slug: slug)
      next unless office
      sources = office.meeting_ingestion_sources.except("documents")
      office.update!(meeting_ingestion_sources: sources)
    end
  end
end
