# Post-discovery deduplication for election data.
# Identifies and merges duplicate races, people, and ballot measures
# using deterministic normalization + LLM classification for ambiguous cases.
#
# Merge logic lives on the models via Deduplicatable concern.
# This service handles grouping, LLM classification, and orchestration.
#
# Merge order: races → measures → people (prevents candidacy FK conflicts)
#
# Usage:
#   ElectionDeduplicationService.new(verbose: true).deduplicate!(election: election)
#   ElectionDeduplicationService.new.deduplicate!  # all elections
class ElectionDeduplicationService
  include VerboseLogging
  include LlmResponseParser

  BATCH_SIZE = 20

  CLASSIFY_DUPLICATES_TOOL = {
    name: "classify_duplicates",
    description: "Classify groups of potentially duplicate election records",
    input_schema: {
      type: "object",
      properties: {
        classifications: {
          type: "array",
          items: {
            type: "object",
            properties: {
              group_index: { type: "integer", description: "The 1-based index of the group" },
              verdict: { type: "string", enum: %w[definite_duplicate likely_duplicate not_duplicate] },
              canonical_index: { type: "integer", description: "1-based index of the record to keep within the group" },
              reasoning: { type: "string", description: "1-2 sentence explanation" }
            },
            required: %w[group_index verdict canonical_index reasoning]
          }
        }
      },
      required: ["classifications"]
    }
  }.freeze

  def initialize(verbose: false)
    self.verbose_logging = verbose
    @removed_duplicates = []
    @stats = { races_merged: 0, people_merged: 0, measures_merged: 0 }
  end

  def deduplicate!(election: nil)
    elections = election ? [election] : Election.all.to_a

    elections.each do |e|
      log "[Dedup] Processing election: #{e.name}"
      indent do
        deduplicate_entity(e.races.includes(:office, candidacies: :person).to_a, :race)
        deduplicate_entity(e.ballot_measures.to_a, :measure)
        deduplicate_entity(people_for_election(e), :person)
      end

      e.update!(metadata: (e.metadata || {}).merge(
        "last_dedup" => {
          "ran_at" => Time.current.iso8601,
          "stats" => @stats.transform_keys(&:to_s),
          "removed_duplicates" => @removed_duplicates
        }
      ))
    end

    log "[Dedup] Complete: #{@stats.inspect}"
    { stats: @stats, removed_duplicates: @removed_duplicates }
  end

  private

  def people_for_election(election)
    person_ids = Candidacy.joins(:race).where(races: { election_id: election.id }).select(:person_id).distinct
    Person.where(id: person_ids).includes(:candidacies).to_a
  end

  # ─── Grouping ──────────────────────────────────────────────────

  def deduplicate_entity(records, entity_type)
    return if records.size < 2

    groups = build_groups(records, entity_type)
    log "[Dedup] #{groups.size} potential #{entity_type} duplicate groups"

    groups.each { |group| process_group(group, entity_type) }
  end

  def build_groups(records, entity_type)
    groups = []
    remaining = records.dup

    # Phase 0 (races only): group by district-specific OCD ID.
    # Races whose OCD ID ends in a district suffix (council_district, sldl, etc.)
    # are removed from `remaining` so they can only merge with an exact OCD-ID
    # match and cannot fall through to the jurisdiction-blind Phase 1 grouping.
    # Citywide/jurisdiction-level OCD IDs stay in `remaining`; the updated
    # dedup_key (which includes jurisdiction base) prevents cross-jurisdiction
    # grouping there.
    if entity_type == :race
      with_district_ocd = remaining.select { |r| r.ocd_id.present? && r.ocd_id.match?(OcdIdBuilder::DISTRICT_SUFFIX_PATTERN) }
      with_district_ocd.group_by(&:ocd_id).each do |_ocd_id, group|
        remaining -= group
        next if group.size < 2
        groups << group
      end
    end

    # Phase 1: group by dedup_key
    if remaining.size > 1
      remaining.group_by(&:dedup_key).each_value do |group|
        groups << group if group.size > 1
      end
    end

    groups
  end

  # ─── Group Processing ──────────────────────────────────────────

  def process_group(group, entity_type)
    if deterministic_match?(group)
      survivor, *duplicates = pick_canonical(group, entity_type)
      duplicates.each { |dup| merge_and_track!(survivor, dup, entity_type, "auto_match") }
    else
      classify_and_merge([group], entity_type)
    end
  end

  def deterministic_match?(group)
    group.map(&:dedup_key).uniq.size == 1
  end

  def pick_canonical(group, entity_type)
    group.sort_by do |record|
      verified = (entity_type != :person && record.respond_to?(:verified) && record.verified) ? 0 : 1
      non_null_count = record.attributes.values.count(&:present?)
      [verified, -non_null_count]
    end
  end

  # ─── LLM Classification ────────────────────────────────────────

  def classify_and_merge(groups, entity_type)
    return if groups.empty?

    groups.each_slice(BATCH_SIZE) do |batch|
      classifications = classify_via_llm(batch, entity_type)

      batch.each_with_index do |group, i|
        result = classifications[i + 1]
        next unless result

        verdict = result["verdict"] || result[:verdict]
        next if verdict == "not_duplicate"

        canonical_idx = (result["canonical_index"] || result[:canonical_index] || 1).to_i - 1
        canonical_idx = 0 if canonical_idx < 0 || canonical_idx >= group.size

        survivor = group[canonical_idx]
        duplicates = group.reject.with_index { |_, idx| idx == canonical_idx }
        duplicates.each { |dup| merge_and_track!(survivor, dup, entity_type, verdict) }
      end
    end
  end

  def classify_via_llm(groups, entity_type)
    text = groups.each_with_index.map do |group, gi|
      items = group.each_with_index.map { |record, ri| record.format_for_dedup(ri + 1) }.join("\n")
      "[Group #{gi + 1}] Type: #{entity_type.to_s.titleize}\n#{items}"
    end.join("\n\n")

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))

    response = llm.chat(
      system: classification_system_prompt,
      messages: [{ role: :user, content: "Classify these #{groups.size} potential duplicate groups:\n\n#{text}" }],
      tools: [CLASSIFY_DUPLICATES_TOOL],
      tool_choice: { type: "tool", name: "classify_duplicates" }
    )

    extract_classifications(response)
  rescue => e
    log "[Dedup] LLM classification error: #{e.class}: #{e.message}"
    Rails.logger.error("[ElectionDeduplicationService] LLM error: #{e.message}")
    {}
  end

  def extract_classifications(response)
    tool_use = response[:tool_use]
    return {} unless tool_use.present?

    input = tool_use.first&.dig(:input) || tool_use.first&.dig("input")
    classifications = input&.dig("classifications") || input&.dig(:classifications) || []

    classifications.index_by { |c| (c["group_index"] || c[:group_index]).to_i }
  end

  def classification_system_prompt
    <<~PROMPT
      You are deduplicating election data that was gathered from multiple sources (Vote Smart, Ballotpedia, SF Elections, CA Secretary of State). The same race, candidate, or ballot measure may appear with slightly different names across sources.

      For each group of potentially duplicate records, classify whether they are duplicates:
      - "definite_duplicate": Clearly the same entity with name/formatting variations (e.g., "State Assembly District 19" vs "California State Assembly, District 19", or "John A. Smith" vs "John Smith")
      - "likely_duplicate": Probably the same entity but with enough differences to be uncertain (e.g., similar office titles in the same jurisdiction)
      - "not_duplicate": Different entities that happen to have similar names

      For canonical_index, prefer the record that is already verified/approved, or the one with more data (more candidates, more sources, etc.).

      Consider:
      - Office name variants (with/without state prefix, different district formatting)
      - Person name variants (middle initials, suffixes like Jr/Sr/III)
      - Measure identifier variants (Proposition vs Prop, different numbering)
      - Shared context (same election, same district) increases likelihood of duplicate

      Use the classify_duplicates tool to return your classifications.
    PROMPT
  end

  # ─── Merge + Tracking ─────────────────────────────────────────

  STAT_KEYS = { race: :races_merged, person: :people_merged, measure: :measures_merged }.freeze

  def merge_and_track!(survivor, duplicate, entity_type, reason)
    stat_key = STAT_KEYS[entity_type]

    survivor.merge_from!(duplicate, reason: reason)
    @stats[stat_key] += 1

    type_name = entity_type == :measure ? "BallotMeasure" : entity_type.to_s.classify
    @removed_duplicates << {
      "type" => type_name,
      "survivor" => survivor.to_s,
      "duplicate" => duplicate.to_s,
      "reason" => reason
    }
    log "[Dedup] Merged #{entity_type}: \"#{duplicate}\" → \"#{survivor}\" (#{reason})"
  rescue => e
    log "[Dedup] Error merging #{entity_type} #{duplicate.id} → #{survivor.id}: #{e.class}: #{e.message}"
    Rails.logger.error("[ElectionDeduplicationService] #{entity_type.to_s.classify} merge error: #{e.message}")
  end
end
