module ChatTools
  class OrganizationRecommendationsTool < BaseTool
    def self.name
      "get_organization_recommendations"
    end

    def self.description
      <<~DESC
        Get political organization recommendations for the user based on their profile and expressed interests.
        Use this when the user asks about getting involved, joining groups, or taking action.
        Returns matched organizations with scores and reasoning.
        Note: Only returns ally organizations (positive GL affinity score). Opposition groups are never recommended.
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
            description: "Optional: focus on organizations related to a specific issue"
          },
          limit: {
            type: "integer",
            description: "Maximum organizations to return (default 5)"
          },
          include_dismissed: {
            type: "boolean",
            description: "Include previously dismissed organizations (default false)"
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
      service = OrganizationMatchingService.new(user)
      service.calculate_matches!

      # Get matches - only from ally organizations (filtered in service)
      scope = user.organization_matches.includes(:organization)
      scope = scope.not_dismissed unless input["include_dismissed"]

      # Filter to allies only (additional safety check)
      scope = scope.joins(:organization).where("organizations.gl_affinity_score >= 0")

      if region.present?
        scope = scope.joins(:organization).where(organizations: { region: region })
      end

      if input["issue_focus"].present?
        scope = scope.joins(:organization)
          .where("organizations.core_issues @> ?", [input["issue_focus"]].to_json)
      end

      # Sort by affinity score first, then match score
      matches = scope
        .joins(:organization)
        .order("organizations.gl_affinity_score DESC, user_organization_matches.match_score DESC")
        .limit(limit)

      if matches.empty?
        return "No matching organizations found. Try expanding your search or updating your profile with more issue positions."
      end

      format_recommendations(matches)
    rescue StandardError => e
      Rails.logger.error("OrganizationRecommendationsTool error: #{e.message}")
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
      output = ["## Recommended Organizations\n"]

      matches.each_with_index do |match, i|
        org = match.organization
        score_pct = (match.match_score.to_f * 100).round(0)

        output << "### #{i + 1}. #{org.name} (#{score_pct}% match)"
        output << org.description if org.description.present?
        output << ""
        output << "**Why this matches:** #{match.match_reasoning}" if match.match_reasoning.present?
        output << "**Core issues:** #{org.core_issues.join(', ')}" if org.core_issues.present?
        output << "**Region:** #{org.region&.titleize}"

        if org.website_url.present?
          output << "**Website:** #{org.website_url}"
        end
        if org.membership_url.present?
          output << "**Join:** #{org.membership_url}"
        end

        output << ""
      end

      output.join("\n")
    end
  end
end
