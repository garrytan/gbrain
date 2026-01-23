class OrganizationMatchingService
  def initialize(user)
    @user = user
  end

  def calculate_matches!
    profile = @user.political_profile
    return [] unless profile.present?

    # Only match with ally organizations (affinity score >= 0)
    organizations = Organization.active.allies

    organizations.find_each do |organization|
      match = calculate_match(organization, profile)
      save_match(organization, match)
    end

    @user.organization_matches.by_score
  end

  private

  def calculate_match(organization, profile)
    scores = []
    reasoning_parts = []
    matching_issues = []

    # Issue alignment scoring
    if profile.issue_positions.present? && organization.core_issues.present?
      user_issues = profile.issue_positions.map { |p| p["issue"].downcase }
      org_issues = organization.core_issues.map(&:downcase)

      overlap = user_issues & org_issues
      if overlap.any?
        issue_score = (overlap.size.to_f / [user_issues.size, org_issues.size].min * 100).round(0)
        scores << { weight: 0.4, score: issue_score }
        matching_issues.concat(overlap)
        reasoning_parts << "shares your interest in #{overlap.join(', ')}"
      end
    end

    # Policy position alignment (if organization has positions)
    if profile.issue_positions.present? && organization.policy_positions.present?
      aligned_count = 0
      total_overlap = 0

      profile.issue_positions.each do |pos|
        issue = pos["issue"].downcase
        next unless organization.policy_positions[issue].present?

        total_overlap += 1
        # Simple alignment check - could be more sophisticated
        user_stance = pos["stance"].downcase
        org_stance = organization.policy_positions[issue].downcase

        if stances_align?(user_stance, org_stance)
          aligned_count += 1
        end
      end

      if total_overlap > 0
        alignment_score = (aligned_count.to_f / total_overlap * 100).round(0)
        scores << { weight: 0.3, score: alignment_score }
        if aligned_count > 0
          reasoning_parts << "aligns with your positions"
        end
      end
    end

    # Semantic similarity using embeddings
    if organization.profile_embedding.present?
      semantic_score = calculate_semantic_similarity(organization, profile)
      if semantic_score > 0
        scores << { weight: 0.3, score: semantic_score }
        if semantic_score > 60
          reasoning_parts << "matches your overall political profile"
        end
      end
    end

    # Calculate weighted average
    if scores.empty?
      final_score = 0.3  # Base score for active organizations
      reasoning = "Limited profile data - update your profile for better matches"
    else
      total_weight = scores.sum { |s| s[:weight] }
      final_score = scores.sum { |s| s[:weight] * s[:score] / 100.0 } / total_weight
      reasoning = reasoning_parts.any? ? "This organization #{reasoning_parts.join(' and ')}" : nil
    end

    {
      score: final_score.round(4),
      reasoning: reasoning,
      matching_issues: matching_issues.uniq
    }
  end

  def stances_align?(user_stance, org_stance)
    # Keywords indicating pro/support stance
    pro_keywords = %w[support pro yes favor build more increase]
    anti_keywords = %w[oppose against no anti stop less decrease]

    user_pro = pro_keywords.any? { |k| user_stance.include?(k) }
    user_anti = anti_keywords.any? { |k| user_stance.include?(k) }
    org_pro = pro_keywords.any? { |k| org_stance.include?(k) }
    org_anti = anti_keywords.any? { |k| org_stance.include?(k) }

    (user_pro && org_pro) || (user_anti && org_anti)
  end

  def calculate_semantic_similarity(organization, profile)
    # Build user profile text
    user_profile_text = build_user_profile_text(profile)
    return 0 if user_profile_text.blank?

    user_embedding = EmbeddingService.embed(user_profile_text)
    return 0 if user_embedding.nil?

    # Calculate cosine similarity
    similarity = cosine_similarity(user_embedding, organization.profile_embedding)

    # Convert to 0-100 score (similarity is -1 to 1, but usually 0 to 1 for similar content)
    ((similarity + 1) / 2 * 100).round(0)
  rescue StandardError => e
    Rails.logger.error("Semantic similarity error: #{e.message}")
    0
  end

  def build_user_profile_text(profile)
    parts = []

    parts << profile.political_origin_story if profile.political_origin_story.present?
    parts << profile.political_goals if profile.political_goals.present?

    if profile.issue_positions.present?
      positions = profile.issue_positions.map do |p|
        "#{p['issue']}: #{p['stance']}"
      end
      parts << "Positions: #{positions.join('; ')}"
    end

    parts.join(". ")
  end

  def cosine_similarity(vec1, vec2)
    # Handle both array and string representations
    v1 = vec1.is_a?(String) ? JSON.parse(vec1) : vec1
    v2 = vec2.is_a?(String) ? JSON.parse(vec2) : vec2

    dot_product = v1.zip(v2).sum { |a, b| a * b }
    magnitude1 = Math.sqrt(v1.sum { |x| x * x })
    magnitude2 = Math.sqrt(v2.sum { |x| x * x })

    return 0 if magnitude1.zero? || magnitude2.zero?
    dot_product / (magnitude1 * magnitude2)
  end

  def save_match(organization, match_data)
    match = @user.organization_matches.find_or_initialize_by(organization: organization)

    match.update!(
      match_score: match_data[:score],
      match_reasoning: match_data[:reasoning],
      matching_issues: match_data[:matching_issues]
    )
  end
end
