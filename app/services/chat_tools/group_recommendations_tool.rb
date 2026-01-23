module ChatTools
  class GroupRecommendationsTool < BaseTool
    def self.name
      "get_group_recommendations"
    end

    def self.description
      <<~DESC
        Get political group recommendations for the user based on their profile and expressed interests.
        Use this when the user asks about getting involved, joining groups, or taking action.
        Returns matched groups with scores and reasoning.
      DESC
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          region: {
            type: "string",
            enum: %w[sf bay_area california national],
            description: "Filter by region (optional, defaults to user's region or 'sf')"
          },
          issue_focus: {
            type: "string",
            description: "Optional: focus on groups related to a specific issue"
          },
          limit: {
            type: "integer",
            description: "Maximum groups to return (default 5)"
          },
          include_dismissed: {
            type: "boolean",
            description: "Include previously dismissed groups (default false)"
          }
        },
        required: []
      }
    end

    def call(input)
      # Normalize input to handle both string and symbol keys
      input = input.with_indifferent_access

      limit = [input["limit"] || 5, 10].min
      region = input["region"] || determine_user_region

      # Calculate matches if needed
      service = GroupMatchingService.new(user)
      service.calculate_matches!

      # Get matches
      scope = user.group_matches.includes(:political_group)
      scope = scope.not_dismissed unless input["include_dismissed"]

      if region.present?
        scope = scope.joins(:political_group).where(political_groups: { region: region })
      end

      if input["issue_focus"].present?
        scope = scope.joins(:political_group)
          .where("political_groups.core_issues @> ?", [input["issue_focus"]].to_json)
      end

      matches = scope.by_score.limit(limit)

      if matches.empty?
        return "No matching groups found. Try expanding your search or updating your profile with more issue positions."
      end

      format_recommendations(matches)
    rescue StandardError => e
      Rails.logger.error("GroupRecommendationsTool error: #{e.message}")
      "Error getting recommendations: #{e.message}"
    end

    private

    def determine_user_region
      return "sf" if user.supervisor_district.present?
      return "bay_area" if user.city&.downcase&.include?("san francisco") ||
                          user.zip_code&.start_with?("94")
      "california"
    end

    def format_recommendations(matches)
      output = ["## Recommended Groups\n"]

      matches.each_with_index do |match, i|
        group = match.political_group
        score_pct = (match.match_score.to_f * 100).round(0)

        output << "### #{i + 1}. #{group.name} (#{score_pct}% match)"
        output << group.description if group.description.present?
        output << ""
        output << "**Why this matches:** #{match.match_reasoning}" if match.match_reasoning.present?
        output << "**Core issues:** #{group.core_issues.join(', ')}" if group.core_issues.present?
        output << "**Region:** #{group.region&.titleize}"

        if group.website_url.present?
          output << "**Website:** #{group.website_url}"
        end
        if group.membership_url.present?
          output << "**Join:** #{group.membership_url}"
        end

        output << ""
      end

      output.join("\n")
    end
  end
end
