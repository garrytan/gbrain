# frozen_string_literal: true

# Runs a single YouShouldMeet eval case.
#
# Phase 1: Clustering — are the right people grouped together?
# Phase 2: Summaries — are taglines and intros warm, concise, and well-toned?
#          (only when test case sets test_summaries: true)
class YouShouldMeetEvalRunner
  include UserProfileFormatter
  include YsmPrompts

  EvalResult = Struct.new(:name, :description, :passed, :failures, :groups, :member_profiles, :duration, keyword_init: true)

  def self.load_all_cases(cases_path)
    Dir.glob("#{cases_path}/**/*.yml").sort.map do |path|
      YAML.safe_load(File.read(path), permitted_classes: [Date, Time])
    end
  end

  def initialize(test_case)
    @test_case = test_case
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
  end

  def run
    start = Time.current
    failures = []

    # Build compact profiles from YAML attendees
    attendees = @test_case["attendees"] || []
    profiles_text = attendees.each_with_index.map do |a, i|
      lines = []
      lines << "#{a['name']} (ID:#{i + 1})"
      lines << "  Location: #{[a['city'], a['state']].compact.join(', ')}"
      lines << "  Summary: #{a['admin_summary']}" if a["admin_summary"].present?
      lines << "  Issues: #{a['civic_issues_selected'].join(', ')}" if a["civic_issues_selected"].present?
      lines.join("\n")
    end.join("\n\n")

    # ── Phase 1: Clustering ──
    group_size = @test_case["group_size"] || 8
    prompt = build_clustering_prompt(profiles_text, attendees.size, group_size: group_size)

    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      system: clustering_system_prompt(group_size: group_size),
      tools: [YouShouldMeetService::CLUSTER_TOOL],
      tool_choice: { type: "tool", name: "cluster_attendees" },
      max_tokens: 16384
    )

    tool_use = response[:tool_use]&.first
    unless tool_use
      return EvalResult.new(
        name: @test_case["name"],
        description: @test_case["description"],
        passed: false,
        failures: [{ type: :no_tool_use, error: "LLM returned no tool_use" }],
        groups: nil,
        member_profiles: nil,
        duration: (Time.current - start).round(2)
      )
    end

    input = tool_use[:input]
    groups = input.is_a?(Hash) ? input["groups"] || input[:groups] : nil

    unless groups
      return EvalResult.new(
        name: @test_case["name"],
        description: @test_case["description"],
        passed: false,
        failures: [{ type: :no_groups, error: "Tool use returned no groups" }],
        groups: nil,
        member_profiles: nil,
        duration: (Time.current - start).round(2)
      )
    end

    # Log groups
    if ENV["EVAL_VERBOSE"] == "1"
      puts "  Groups returned: #{groups.size}"
      groups.each do |g|
        puts "    #{g['name']}: #{(g['user_ids'] || []).size} members — #{g['connection_theme']}"
      end
    end

    # ── Phase 2: Summaries (optional) ──
    member_profiles = nil
    if @test_case["test_summaries"]
      member_profiles = run_phase2(groups.first, attendees, failures)
    end

    # ── Evaluate expectations ──
    evaluate_expectations(failures, groups, member_profiles, attendees)

    EvalResult.new(
      name: @test_case["name"],
      description: @test_case["description"],
      passed: failures.empty?,
      failures: failures,
      groups: groups,
      member_profiles: member_profiles,
      duration: (Time.current - start).round(2)
    )
  end

  private

  def run_phase2(group, attendees, failures)
    return nil unless group

    # Build full profiles for the first group's members
    user_ids = (group["user_ids"] || []).map(&:to_i)
    group_attendees = user_ids.filter_map { |id| attendees[id - 1] }

    if group_attendees.empty?
      failures << { type: :phase2_error, error: "No valid attendees in first group for Phase 2" }
      return nil
    end

    # Build full profiles from YAML (mirrors format_profile_full but from YAML data)
    profiles_text = group_attendees.each_with_index.map do |a, _i|
      original_idx = attendees.index(a)
      lines = []
      lines << "#{a['name']} (ID:#{original_idx + 1})"
      lines << "  Location: #{[a['city'], a['state']].compact.join(', ')}"
      lines << "  Summary: #{a['admin_summary']}" if a["admin_summary"].present?
      lines << "  Issues: #{a['civic_issues_selected'].join(', ')}" if a["civic_issues_selected"].present?
      lines.join("\n")
    end.join("\n\n")

    group_data = {
      "name" => group["name"],
      "connection_theme" => group["connection_theme"]
    }

    prompt = build_summary_prompt(profiles_text, group_data)

    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [YouShouldMeetService::SUMMARY_TOOL],
      tool_choice: { type: "tool", name: "write_introductions" },
      max_tokens: 4096
    )

    tool_use = response[:tool_use]&.first
    unless tool_use
      failures << { type: :phase2_error, error: "Phase 2 LLM returned no tool_use" }
      return nil
    end

    input = tool_use[:input]
    profiles = input.is_a?(Hash) ? input["member_profiles"] || input[:member_profiles] : nil

    unless profiles
      failures << { type: :phase2_error, error: "Phase 2 tool use returned no member_profiles" }
      return nil
    end

    # Log summaries
    if ENV["EVAL_VERBOSE"] == "1"
      puts "  Phase 2 summaries for '#{group['name']}':"
      profiles.each do |mp|
        puts "    #{mp['name']}:"
        puts "      Tagline: #{mp['tagline']}"
        puts "      Summary: #{mp['summary']}"
      end
    end

    profiles
  end

  def evaluate_expectations(failures, groups, member_profiles, attendees)
    (@test_case["expectations"] || []).each do |exp|
      case exp["type"]
      when "group_count_range"
        count = groups.size
        unless count.between?(exp["min"], exp["max"])
          failures << { type: :group_count_range, error: "Expected #{exp['min']}-#{exp['max']} groups, got #{count}" }
        end

      when "group_size_range"
        groups.each do |g|
          size = (g["user_ids"] || []).size
          unless size.between?(exp["min"], exp["max"])
            failures << { type: :group_size_range, error: "Group '#{g['name']}' has #{size} members (expected #{exp['min']}-#{exp['max']})" }
          end
        end

      when "all_attendees_assigned"
        all_ids = (1..attendees.size).to_set
        assigned_ids = groups.flat_map { |g| g["user_ids"] || [] }.map(&:to_i).to_set
        missing = all_ids - assigned_ids
        if missing.any?
          missing_names = missing.map { |id| attendees[id - 1]["name"] }
          failures << { type: :all_attendees_assigned, error: "Missing attendees: #{missing_names.join(', ')}" }
        end

      when "no_duplicate_assignments"
        all_user_ids = groups.flat_map { |g| g["user_ids"] || [] }.map(&:to_i)
        duplicates = all_user_ids.tally.select { |_, count| count > 1 }
        if duplicates.any?
          dup_names = duplicates.keys.map { |id| attendees[id - 1]["name"] }
          failures << { type: :no_duplicate_assignments, error: "Duplicate assignments: #{dup_names.join(', ')}" }
        end

      when "group_names_descriptive"
        generic_names = groups.select { |g| g["name"].to_s.match?(/^(Group \d+|Team \d+|Cluster \d+)$/i) }
        if generic_names.any?
          failures << { type: :group_names_descriptive, error: "Generic group names: #{generic_names.map { |g| g['name'] }.join(', ')}" }
        end

      when "talking_points_specific"
        groups.each do |g|
          points = g["talking_points"] || []
          if points.empty?
            failures << { type: :talking_points_specific, error: "Group '#{g['name']}' has no talking points" }
          end
          generic_points = points.select { |p| p.to_s.length < 20 }
          if generic_points.any?
            failures << { type: :talking_points_specific, error: "Group '#{g['name']}' has overly short talking points: #{generic_points.inspect}" }
          end
        end

      when "themes_not_generic"
        forbidden = exp["forbidden_themes"] || []
        groups.each do |g|
          theme = g["connection_theme"].to_s.downcase
          forbidden.each do |f|
            if theme.include?(f.downcase)
              failures << { type: :themes_not_generic, error: "Group '#{g['name']}' has generic theme containing '#{f}'" }
            end
          end
        end

      when "geographic_clustering"
        sf_cities = %w[san\ francisco]
        sb_cities = %w[palo\ alto mountain\ view san\ jose sunnyvale]
        eb_cities = %w[oakland berkeley fremont]

        has_geo_group = groups.any? do |g|
          ids = (g["user_ids"] || []).map(&:to_i)
          cities = ids.filter_map { |id| attendees[id - 1]&.dig("city")&.downcase }
          sf_count = cities.count { |c| sf_cities.include?(c) }
          sb_count = cities.count { |c| sb_cities.include?(c) }
          eb_count = cities.count { |c| eb_cities.include?(c) }
          total = cities.size
          next false if total == 0
          [sf_count, sb_count, eb_count].max.to_f / total >= 0.5
        end

        unless has_geo_group
          failures << { type: :geographic_clustering, error: "No group has geographic concentration (majority from same sub-region)" }
        end

      # ── Phase 2 expectations ──

      when "taglines_present"
        next unless member_profiles
        member_profiles.each do |mp|
          tagline = mp["tagline"] || mp[:tagline]
          if tagline.blank?
            failures << { type: :taglines_present, error: "#{mp['name'] || mp[:name]} has no tagline" }
          end
        end

      when "taglines_max_length"
        next unless member_profiles
        max_len = exp["max"] || 100
        member_profiles.each do |mp|
          tagline = mp["tagline"] || mp[:tagline]
          if tagline.present? && tagline.length > max_len
            failures << { type: :taglines_max_length, error: "#{mp['name'] || mp[:name]} tagline is #{tagline.length} chars (max #{max_len}): \"#{tagline}\"" }
          end
        end

      when "summaries_concise"
        next unless member_profiles
        max_words = exp["max_words"] || 50
        member_profiles.each do |mp|
          summary = mp["summary"] || mp[:summary]
          word_count = summary.to_s.split.size
          if word_count > max_words
            failures << { type: :summaries_concise, error: "#{mp['name'] || mp[:name]} summary is #{word_count} words (max #{max_words}): \"#{summary}\"" }
          end
        end

      when "tone_welcoming"
        next unless member_profiles
        forbidden = exp["forbidden_phrases"] || []
        member_profiles.each do |mp|
          name = mp["name"] || mp[:name]
          summary = (mp["summary"] || mp[:summary]).to_s.downcase
          tagline = (mp["tagline"] || mp[:tagline]).to_s.downcase
          text = "#{tagline} #{summary}"
          forbidden.each do |phrase|
            if text.include?(phrase.downcase)
              failures << { type: :tone_welcoming, error: "#{name} contains forbidden phrase '#{phrase}'" }
            end
          end
        end
      end
    end
  end
end
