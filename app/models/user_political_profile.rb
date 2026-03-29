class UserPoliticalProfile < ApplicationRecord
  # == Data Documentation ==
  # User political engagement profile. Stores issue_positions JSONB Array and expertise_level.
  #
  # == Key Columns ==
  # admired_politicians: jsonb (nullable).
  # completeness_score: integer (nullable).
  # disliked_politicians: jsonb (nullable).
  # garrys_list_motivation: text (nullable).
  # issue_positions: jsonb (nullable).
  # political_goals: text (nullable).
  # political_origin_story: text (nullable).
  # profile_summary: text (nullable).
  # questions_asked: jsonb (nullable).
  # summary_updated_at: datetime (nullable).
  # user_id: integer.

  belongs_to :user

  # Completeness scoring weights
  FIELD_WEIGHTS = {
    political_origin_story: 20,
    garrys_list_motivation: 15,
    political_goals: 20,
    issue_positions: 25,
    admired_politicians: 10,
    disliked_politicians: 10
  }.freeze

  # Priority-ordered questions for building user profile
  # The origin story is THE most important - always ask first
  PROFILE_QUESTIONS = [
    { key: :political_origin_story, question: "What got you into politics in the first place?" },
    { key: :issue_positions, question: "What's the one issue that matters most to you right now - and why?" },
    { key: :political_goals, question: "Are you just trying to vote smart, or looking to get more involved?" },
    { key: :admired_politicians, question: "Anyone in local politics you actually trust or admire?" },
    { key: :disliked_politicians, question: "Who in SF politics really pisses you off?" },
    { key: :garrys_list_motivation, question: "What brought you to Garry's List specifically?" }
  ].freeze

  # Follow-up questions when we already know something
  DEEPENING_QUESTIONS = {
    political_origin_story: [
      "Has your political thinking changed since then, or stayed pretty consistent?",
      "What would surprise people about your political views?"
    ],
    issue_positions: [
      "You mentioned %{issue} - what would actually fix it in your view?",
      "On %{issue} - is that from personal experience or more from following the debate?"
    ],
    admired_politicians: [
      "You mentioned liking %{name} - what specifically do they do that you appreciate?",
      "If %{name} ran for higher office, would you support them?"
    ],
    disliked_politicians: [
      "You mentioned not liking %{name} - is there anything they could do to change your mind?",
      "What would it take for someone like %{name} to earn your trust?"
    ]
  }.freeze

  def calculate_completeness_score
    score = 0

    score += FIELD_WEIGHTS[:political_origin_story] if political_origin_story.present?
    score += FIELD_WEIGHTS[:garrys_list_motivation] if garrys_list_motivation.present?
    score += FIELD_WEIGHTS[:political_goals] if political_goals.present?
    score += FIELD_WEIGHTS[:issue_positions] if issue_positions.present? && issue_positions.any?
    score += FIELD_WEIGHTS[:admired_politicians] if admired_politicians.present? && admired_politicians.any?
    score += FIELD_WEIGHTS[:disliked_politicians] if disliked_politicians.present? && disliked_politicians.any?

    score
  end

  def update_completeness_score!
    update!(completeness_score: calculate_completeness_score)
  end

  def next_question
    # Priority 1: If we don't have origin story, always ask that first
    if political_origin_story.blank?
      return "What got you into politics in the first place?"
    end

    # Priority 2: Deepening questions based on what we know
    deepening = suggested_deepening_question
    return deepening if deepening

    # Priority 3: Fill in missing profile fields
    PROFILE_QUESTIONS.each do |q|
      value = send(q[:key])
      next if questions_asked&.include?(q[:key].to_s)

      if value.blank? || (value.is_a?(Array) && value.empty?)
        return q[:question]
      end
    end

    # If we know a lot, ask about goals/action
    if completeness_score >= 50 && political_goals.blank?
      return "You seem pretty engaged - are you looking to just vote smart, or get more involved?"
    end

    nil
  end

  def suggested_deepening_question
    # Pick a random deepening question based on what we know
    options = []

    if issue_positions.present? && issue_positions.any?
      issue = issue_positions.first
      DEEPENING_QUESTIONS[:issue_positions]&.each do |q|
        options << q % { issue: issue["issue"] }
      end
    end

    if admired_politicians.present? && admired_politicians.any?
      pol = admired_politicians.first
      DEEPENING_QUESTIONS[:admired_politicians]&.each do |q|
        options << q % { name: pol["name"] }
      end
    end

    if disliked_politicians.present? && disliked_politicians.any?
      pol = disliked_politicians.first
      DEEPENING_QUESTIONS[:disliked_politicians]&.each do |q|
        options << q % { name: pol["name"] }
      end
    end

    if political_origin_story.present? && completeness_score < 80
      DEEPENING_QUESTIONS[:political_origin_story]&.each do |q|
        options << q
      end
    end

    options.sample
  end

  def mark_question_asked(key)
    self.questions_asked ||= []
    self.questions_asked << key.to_s unless questions_asked.include?(key.to_s)
    save!
  end

  # Field names that should never be stored as values (LLM hallucination protection)
  INVALID_FIELD_VALUES = %w[name issue stance position politician reasons confidence].freeze

  # Normalize issue names to canonical forms to prevent duplicates
  # Maps variations to a canonical issue name
  ISSUE_ALIASES = {
    # Business/taxes
    "ceo tax" => "business_taxes",
    "ceo_tax" => "business_taxes",
    "business tax" => "business_taxes",
    "business_tax" => "business_taxes",
    "business taxes" => "business_taxes",
    "business_taxes" => "business_taxes",
    "business policy" => "business_taxes",
    "business_policy" => "business_taxes",
    "corporate tax" => "business_taxes",
    "prop m" => "business_taxes",
    "gross receipts tax" => "business_taxes",
    "grt" => "business_taxes",
    # Housing
    "housing" => "housing",
    "housing policy" => "housing",
    "housing_policy" => "housing",
    "yimby" => "housing",
    "nimby" => "housing",
    "development" => "housing",
    "building" => "housing",
    "rent" => "housing",
    "rent control" => "housing",
    # Public safety
    "crime" => "public_safety",
    "safety" => "public_safety",
    "public safety" => "public_safety",
    "public_safety" => "public_safety",
    "police" => "public_safety",
    "policing" => "public_safety",
    # Homelessness
    "homelessness" => "homelessness",
    "homeless" => "homelessness",
    "encampments" => "homelessness",
    "tents" => "homelessness",
    # Transit
    "transit" => "transit",
    "transportation" => "transit",
    "muni" => "transit",
    "bart" => "transit"
  }.freeze

  def normalize_issue_name(issue)
    return issue if issue.blank?
    normalized = issue.to_s.downcase.strip
    ISSUE_ALIASES[normalized] || normalized
  end

  def add_issue_position(issue:, stance:, reasoning: nil, confidence: 70)
    # Reject bogus values that are just field names
    return if issue.blank? || INVALID_FIELD_VALUES.include?(issue.to_s.downcase.strip)
    return if stance.blank?

    self.issue_positions ||= []

    # Normalize the issue name to prevent duplicates
    normalized_issue = normalize_issue_name(issue)

    # Update existing or add new (check both normalized and original)
    existing = issue_positions.find { |p|
      normalize_issue_name(p["issue"]) == normalized_issue
    }

    if existing
      # Update existing position - merge reasoning, keep best stance description
      existing["stance"] = stance
      existing["reasoning"] = [existing["reasoning"], reasoning].compact.uniq.join("; ") if reasoning.present?
      existing["confidence"] = [existing["confidence"].to_i, confidence].max
      existing["updated_at"] = Time.current.iso8601
      # Keep the more descriptive issue name
      existing["issue"] = issue if issue.length > existing["issue"].length
    else
      issue_positions << {
        "issue" => issue,
        "stance" => stance,
        "reasoning" => reasoning,
        "confidence" => confidence,
        "created_at" => Time.current.iso8601
      }
    end
    save!
  end

  def add_admired_politician(name:, reasons:, confidence: 70)
    # Reject bogus values that are just field names
    return if name.blank? || INVALID_FIELD_VALUES.include?(name.to_s.downcase.strip)
    return if reasons.blank?

    self.admired_politicians ||= []

    existing = admired_politicians.find { |p| p["name"].downcase == name.downcase }
    if existing
      existing["reasons"] = reasons
      existing["confidence"] = [existing["confidence"].to_i, confidence].max
    else
      admired_politicians << { "name" => name, "reasons" => reasons, "confidence" => confidence }
    end
    save!
  end

  def add_disliked_politician(name:, reasons:, confidence: 70)
    # Reject bogus values that are just field names
    return if name.blank? || INVALID_FIELD_VALUES.include?(name.to_s.downcase.strip)
    return if reasons.blank?

    self.disliked_politicians ||= []

    existing = disliked_politicians.find { |p| p["name"].downcase == name.downcase }
    if existing
      existing["reasons"] = reasons
      existing["confidence"] = [existing["confidence"].to_i, confidence].max
    else
      disliked_politicians << { "name" => name, "reasons" => reasons, "confidence" => confidence }
    end
    save!
  end

  def to_context_hash
    {
      political_origin_story: political_origin_story,
      garrys_list_motivation: garrys_list_motivation,
      political_goals: political_goals,
      issue_positions: issue_positions,
      admired_politicians: admired_politicians,
      disliked_politicians: disliked_politicians,
      profile_summary: profile_summary,
      completeness_score: completeness_score
    }.compact_blank
  end
end
