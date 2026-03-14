# Post-discovery deduplication for election data.
# Identifies and merges duplicate races, people, and ballot measures
# using deterministic normalization + LLM classification for ambiguous cases.
#
# Two dedup scopes:
#   1. Pending vs pending — items discovered twice
#   2. Pending vs approved — newly discovered item duplicates something already verified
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
        deduplicate_races(e)
        deduplicate_measures(e)
        deduplicate_people(e)
      end

      # Store results in election metadata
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

  # ─── Race Deduplication ─────────────────────────────────────────

  def deduplicate_races(election)
    all_races = election.races.includes(:office, candidacies: :person).to_a
    return if all_races.size < 2

    groups = build_race_groups(all_races)
    log "[Dedup] #{groups.size} potential race duplicate groups"

    groups.each do |group|
      process_group(group, :race)
    end
  end

  def build_race_groups(races)
    groups = []
    remaining = races.dup

    # Phase 0: Group by OCD ID — but only for district-specific OCD IDs.
    # Citywide/statewide OCD IDs (e.g., ocd-division/.../state:ca) are shared by
    # many different offices (Governor, AG, Treasurer), so they're not a valid
    # dedup signal. Only OCD IDs with a district suffix (sldl:, sldu:, cd:,
    # council_district:, etc.) uniquely identify a race.
    with_district_ocd = remaining.select { |r| r.ocd_id.present? && r.ocd_id.match?(/(?:sldl|sldu|cd|council_district|district):\d+/) }
    ocd_groups = with_district_ocd.group_by { |r| r.ocd_id }
    ocd_groups.each do |_ocd_id, group|
      next if group.size < 2
      groups << group
      remaining -= group
    end

    # Phase 1: Group remaining by normalized office title + district_number
    if remaining.size > 1
      name_grouped = remaining.group_by do |race|
        office_title = race.office&.title || race.name
        normalized = DiscoveryNormalizer.normalize_office_title(office_title)
        norm_title = normalized[:office_title]&.downcase&.strip || office_title.downcase.strip
        district = normalized[:district_number] || race.district_number
        [norm_title, district]
      end
      name_grouped.values.each do |group|
        groups << group if group.size > 1
      end
    end

    groups
  end

  # ─── Ballot Measure Deduplication ───────────────────────────────

  def deduplicate_measures(election)
    all_measures = election.ballot_measures.to_a
    return if all_measures.size < 2

    groups = build_measure_groups(all_measures)
    log "[Dedup] #{groups.size} potential measure duplicate groups"

    groups.each do |group|
      process_group(group, :measure)
    end
  end

  def build_measure_groups(measures)
    grouped = measures.group_by do |m|
      normalized = DiscoveryNormalizer.normalize_measure_id(m.identifier) || m.identifier
      normalized.downcase.strip
    end

    grouped.values.select { |group| group.size > 1 }
  end

  # ─── Person Deduplication ───────────────────────────────────────

  def deduplicate_people(election)
    # Get all people with candidacies in this election
    person_ids = Candidacy.joins(:race).where(races: { election_id: election.id }).select(:person_id).distinct
    all_people = Person.where(id: person_ids).includes(:candidacies).to_a
    return if all_people.size < 2

    groups = build_person_groups(all_people)
    log "[Dedup] #{groups.size} potential person duplicate groups"

    groups.each do |group|
      process_group(group, :person)
    end
  end

  def build_person_groups(people)
    grouped = people.group_by do |p|
      normalized = DiscoveryNormalizer.normalize_candidate_name(p.name)
      normalized[:normalized_name]&.downcase&.strip || p.name.downcase.strip
    end

    grouped.values.select { |group| group.size > 1 }
  end

  # ─── Group Processing ──────────────────────────────────────────

  def process_group(group, entity_type)
    # Check if all items have the same normalized name (exact deterministic match)
    if deterministic_match?(group, entity_type)
      survivor, *duplicates = pick_canonical(group, entity_type)
      duplicates.each do |dup|
        merge_records!(survivor, dup, entity_type, "auto_match")
      end
    else
      # Send to LLM for classification
      classify_and_merge([group], entity_type)
    end
  end

  def deterministic_match?(group, entity_type)
    keys = group.map { |record| dedup_key(record, entity_type) }.uniq
    keys.size == 1
  end

  def dedup_key(record, entity_type)
    case entity_type
    when :race
      office_title = record.office&.title || record.name
      normalized = DiscoveryNormalizer.normalize_office_title(office_title)
      norm_title = normalized[:office_title]&.downcase&.strip || office_title.downcase.strip
      district = normalized[:district_number] || record.district_number
      [norm_title, district]
    when :measure
      normalized = DiscoveryNormalizer.normalize_measure_id(record.identifier) || record.identifier
      normalized.downcase.strip
    when :person
      normalized = DiscoveryNormalizer.normalize_candidate_name(record.name)
      normalized[:normalized_name]&.downcase&.strip || record.name.downcase.strip
    end
  end

  def pick_canonical(group, entity_type)
    # Prefer verified > unverified, then most non-null fields
    group.sort_by do |record|
      verified = case entity_type
                 when :race, :measure then record.respond_to?(:verified) && record.verified ? 0 : 1
                 else 1
      end
      # Count non-null fields as tiebreaker (more data = better)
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

        duplicates.each do |dup|
          merge_records!(survivor, dup, entity_type, verdict)
        end
      end
    end
  end

  def classify_via_llm(groups, entity_type)
    text = groups.each_with_index.map do |group, gi|
      items = group.each_with_index.map do |record, ri|
        format_record(record, entity_type, ri + 1)
      end.join("\n")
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

  def format_record(record, entity_type, index)
    case entity_type
    when :race
      verified_label = record.verified ? "verified" : "pending"
      sources = record.data_sources.keys.join(", ") if record.data_sources.present?
      "  [#{index}] \"#{record}\" (office: #{record.office&.title || 'n/a'}, district: #{record.district_number || 'n/a'}, #{verified_label}, sources: #{sources || 'none'}, candidates: #{record.candidacies.size})"
    when :person
      races_str = record.candidacies.map { |c| c.race.to_s }.join(", ")
      "  [#{index}] \"#{record.name}\" (party: #{record.party || 'n/a'}, races: #{races_str}, sources: #{record.data_sources&.keys&.join(', ') || 'none'})"
    when :measure
      verified_label = record.verified ? "verified" : "pending"
      "  [#{index}] \"#{record.identifier}: #{record.title}\" (#{verified_label}, sources: #{record.data_sources&.keys&.join(', ') || 'none'})"
    end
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

  # ─── Merge Logic ────────────────────────────────────────────────

  def merge_records!(survivor, duplicate, entity_type, reason)
    case entity_type
    when :race then merge_race!(survivor, duplicate, reason)
    when :person then merge_person!(survivor, duplicate, reason)
    when :measure then merge_measure!(survivor, duplicate, reason)
    end
  end

  def merge_race!(survivor, duplicate, reason)
    ActiveRecord::Base.transaction do
      # Reassign candidacies (skip conflicts)
      duplicate.candidacies.each do |candidacy|
        if Candidacy.exists?(race_id: survivor.id, person_id: candidacy.person_id)
          candidacy.destroy!
        else
          candidacy.update!(race_id: survivor.id)
        end
      end

      # Merge metadata
      merge_data_sources!(survivor, duplicate)
      survivor.ballotpedia_url = duplicate.ballotpedia_url if duplicate.ballotpedia_url.present? && survivor.ballotpedia_url.blank?
      survivor.ocd_id = duplicate.ocd_id if duplicate.ocd_id.present? && survivor.ocd_id.blank?
      survivor.save!

      duplicate.reload.destroy!
    end

    @stats[:races_merged] += 1
    @removed_duplicates << {
      "type" => "Race",
      "survivor" => survivor.to_s,
      "duplicate" => duplicate.to_s,
      "reason" => reason
    }
    log "[Dedup] Merged race: \"#{duplicate}\" → \"#{survivor}\" (#{reason})"
  rescue => e
    log "[Dedup] Error merging race #{duplicate.id} → #{survivor.id}: #{e.class}: #{e.message}"
    Rails.logger.error("[ElectionDeduplicationService] Race merge error: #{e.message}")
  end

  def merge_person!(survivor, duplicate, reason)
    ActiveRecord::Base.transaction do
      # Reassign candidacies (skip conflicts)
      duplicate.candidacies.each do |candidacy|
        if Candidacy.exists?(race_id: candidacy.race_id, person_id: survivor.id)
          candidacy.destroy!
        else
          candidacy.update!(person_id: survivor.id)
        end
      end

      # Reassign incumbencies
      duplicate.incumbencies.update_all(person_id: survivor.id) if duplicate.respond_to?(:incumbencies)

      # Merge metadata
      merge_data_sources!(survivor, duplicate)
      survivor.ballotpedia_url = duplicate.ballotpedia_url if duplicate.ballotpedia_url.present? && survivor.ballotpedia_url.blank?
      survivor.vote_smart_id = duplicate.vote_smart_id if duplicate.respond_to?(:vote_smart_id) && duplicate.vote_smart_id.present? && survivor.vote_smart_id.blank?
      survivor.save!

      duplicate.reload.destroy!
    end

    @stats[:people_merged] += 1
    @removed_duplicates << {
      "type" => "Person",
      "survivor" => survivor.name,
      "duplicate" => duplicate.name,
      "reason" => reason
    }
    log "[Dedup] Merged person: \"#{duplicate.name}\" → \"#{survivor.name}\" (#{reason})"
  rescue => e
    log "[Dedup] Error merging person #{duplicate.id} → #{survivor.id}: #{e.class}: #{e.message}"
    Rails.logger.error("[ElectionDeduplicationService] Person merge error: #{e.message}")
  end

  def merge_measure!(survivor, duplicate, reason)
    ActiveRecord::Base.transaction do
      # Merge metadata
      merge_data_sources!(survivor, duplicate)
      survivor.official_summary = duplicate.official_summary if duplicate.respond_to?(:official_summary) && duplicate.official_summary.present? && survivor.official_summary.blank?
      survivor.plain_english_summary = duplicate.plain_english_summary if duplicate.plain_english_summary.present? && survivor.plain_english_summary.blank?
      survivor.ballotpedia_url = duplicate.ballotpedia_url if duplicate.respond_to?(:ballotpedia_url) && duplicate.ballotpedia_url.present? && survivor.ballotpedia_url.blank?
      # Merge vote counts (prefer non-nil)
      %i[yes_votes no_votes yes_pct no_pct].each do |field|
        if duplicate.respond_to?(field) && duplicate.send(field).present? && survivor.send(field).blank?
          survivor.send("#{field}=", duplicate.send(field))
        end
      end
      survivor.save!

      duplicate.reload.destroy!
    end

    @stats[:measures_merged] += 1
    @removed_duplicates << {
      "type" => "BallotMeasure",
      "survivor" => "#{survivor.identifier}: #{survivor.title}",
      "duplicate" => "#{duplicate.identifier}: #{duplicate.title}",
      "reason" => reason
    }
    log "[Dedup] Merged measure: \"#{duplicate.identifier}\" → \"#{survivor.identifier}\" (#{reason})"
  rescue => e
    log "[Dedup] Error merging measure #{duplicate.id} → #{survivor.id}: #{e.class}: #{e.message}"
    Rails.logger.error("[ElectionDeduplicationService] Measure merge error: #{e.message}")
  end

  def merge_data_sources!(survivor, duplicate)
    return unless duplicate.respond_to?(:data_sources) && survivor.respond_to?(:data_sources)
    survivor.data_sources = (survivor.data_sources || {}).merge(duplicate.data_sources || {})
  end
end
