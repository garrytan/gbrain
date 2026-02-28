# frozen_string_literal: true

# Runs a single YouShouldMeet clustering eval case.
#
# Creates ephemeral users and an event, runs Phase 1 clustering,
# then evaluates the grouping against expectations from the YAML case.
#
# Phase 2 (summaries) is NOT tested here — that's a separate quality concern.
# This eval focuses on: are the right people grouped together?
class YouShouldMeetEvalRunner
  include UserProfileFormatter

  EvalResult = Struct.new(:name, :description, :passed, :failures, :groups, :duration, keyword_init: true)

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

    # Call Phase 1 clustering
    target_groups = (attendees.size / 7.0).ceil
    prompt = build_clustering_prompt(profiles_text, attendees.size, target_groups)

    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      system: clustering_system_prompt,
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

    # Evaluate expectations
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
        # Check if at least one group has majority from same sub-region
        # Sub-regions: SF, South Bay (PA/MV/SJ/SV), East Bay (Oak/Berk/Fre)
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
      end
    end

    EvalResult.new(
      name: @test_case["name"],
      description: @test_case["description"],
      passed: failures.empty?,
      failures: failures,
      groups: groups,
      duration: (Time.current - start).round(2)
    )
  end

  private

  def clustering_system_prompt
    <<~SYSTEM
      You are an expert event organizer who creates introduction groups for civic engagement events.
      Your goal is to cluster attendees into groups of 5-10 people who would have the most interesting
      conversations together. Prioritize:
      1. Shared action verbs — people who want to DO similar things (build, reform, organize, fund)
      2. Complementary expertise — mix practitioners with advocates, funders with builders
      3. Geographic proximity — people in the same city/area when possible
      4. Specific shared interests — not generic "civic engagement" but specific issues they care about
    SYSTEM
  end

  def build_clustering_prompt(profiles_text, attendee_count, target_groups)
    <<~PROMPT
      Here are #{attendee_count} confirmed attendees for an upcoming event. Cluster them into approximately
      #{target_groups} groups of 5-10 people each. Every attendee must appear in exactly one group.

      For each group, provide:
      - A short, specific name (not generic like "Group 1" — something like "The Housing Builders" or "East Bay Education Reformers")
      - A connection_theme explaining WHY these people should meet (be specific about what they share)
      - 3-5 talking_points that are specific and provocative conversation starters (reference actual shared interests)
      - The user_ids of members in this group

      ATTENDEE PROFILES:

      #{profiles_text}
    PROMPT
  end
end
