# Executes confirmed PendingToolAction writes.
#
# Each tool_name maps to an executor method. The executor reads from
# action.proposal_data (never from request params) and performs the write.
#
# New confirmable tools register here by adding a case to execute!.
#
# Usage (called by PendingToolAction#confirm!, not directly):
#   PendingToolActionExecutor.execute!(action, confirmed_by: admin)
#
class PendingToolActionExecutor
  class UnknownToolError < StandardError; end

  def self.execute!(action, confirmed_by:)
    executor = EXECUTORS[action.tool_name]
    raise UnknownToolError, "No executor registered for tool: #{action.tool_name}" unless executor

    executor.call(action, confirmed_by)
  end

  def self.execute_meeting_tracking!(action, _confirmed_by)
    data = action.proposal_data.with_indifferent_access

    # Derive OCD base from jurisdiction name (e.g. "San Francisco" → place:san_francisco)
    jurisdiction_name = data[:jurisdiction_name]
    slug_name = jurisdiction_name.to_s.downcase.sub(/\s+county\z/, "").gsub(/[^a-z0-9\s]/, "").gsub(/\s+/, "_")
    ocd_base = if OcdIdBuilder::CA_PLACES.include?(slug_name) || OcdIdBuilder::EXTRA_CA_PLACES.include?(slug_name)
      "#{OcdIdBuilder::PREFIX}/state:ca/place:#{slug_name}"
    elsif OcdIdBuilder::CA_COUNTIES.include?(slug_name)
      "#{OcdIdBuilder::PREFIX}/state:ca/county:#{slug_name}"
    end

    # Jurisdiction FK is required by the offices.jurisdiction_id NOT NULL constraint.
    # Compatibility-only — no reader uses the FK for display anymore (OCD ID is authoritative).
    jurisdiction_for_fk = Jurisdiction.find_or_create_by!(name: jurisdiction_name) do |j|
      j.code = jurisdiction_name.parameterize
      j.jurisdiction_type = "municipal"
    end

    office = Office.find_or_create_by!(slug: data[:slug]) do |o|
      o.title = data[:office_title]
      o.jurisdiction = jurisdiction_for_fk
      o.ocd_id = ocd_base
      o.level = data[:level] || "municipal"
      o.meeting_ingestion_sources = data[:meeting_ingestion_sources] || {}
    end

    "Created Office: #{office.title} (#{office.jurisdiction_display || jurisdiction_name})"
  end

  EXECUTORS = {
    "meeting_tracking" => method(:execute_meeting_tracking!)
  }.freeze
end
