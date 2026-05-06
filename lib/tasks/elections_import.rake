# Manual injection of voter guide content from an external AI agent.
#
# The cron jobs that used to discover, enrich, scrape, and brief races have
# all been disabled in favor of this manual flow. See docs/ELECTION_DATA.md
# for the payload schema and full workflow.
#
# Usage:
#   bin/rails "elections:import[tmp/elections/june-2026-ca-primary.json]"
#   bin/rails "elections:import[tmp/elections/june-2026-ca-primary.json,dry_run]"
namespace :elections do
  desc "Import a manually-curated voter guide payload (JSON file)"
  task :import, [:path, :mode] => :environment do |_, args|
    path = args[:path]
    abort "Usage: rake \"elections:import[path/to/payload.json]\"" if path.blank?
    abort "File not found: #{path}" unless File.exist?(path)

    dry_run = args[:mode].to_s == "dry_run"
    payload = JSON.parse(File.read(path))

    puts "Importing #{path}#{' (DRY RUN)' if dry_run}"
    result = ElectionPayloadImporter.new(payload, dry_run: dry_run).import!
    puts result
  rescue ElectionPayloadImporter::ValidationError => e
    puts "Validation failed:"
    e.errors.each { |err| puts "  - #{err}" }
    abort
  rescue JSON::ParserError => e
    abort "Invalid JSON: #{e.message}"
  end
end
