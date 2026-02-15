class ApplicantAffinityScorer
  class Error < StandardError; end

  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are screening a membership applicant for Garry's List, a 501(c)(4) civic
    engagement community focused on common-sense, pro-growth, pro-housing politics
    in the Bay Area and California. The community is politically independent —
    it rejects both far-left progressivism AND far-right extremism.

    Analyze the applicant's social media content and profile for alignment with
    our community values. Score from -100 (strongly misaligned) to 100 (strongly aligned).

    ## NEGATIVE SIGNALS — Far Left
    - DSA membership, socialist/marxist/communist identification
    - "Abolish", "defund", "ACAB", "eat the rich", "comrade" rhetoric
    - Labor union organizing or professional activism
    - City-funded nonprofit leadership or ties
    - Anti-development, anti-housing, NIMBY activism
    - SF progressive political machine ties (Board of Supervisors allies,
      tenant union organizing, progressive slate endorsements)
    - Cancel culture participation (organized boycotts, doxxing, pile-ons)
    - BLM/Antifa activist identity (not just supporter, but organizer/promoter)

    ## NEGATIVE SIGNALS — Far Right
    - White nationalist, groyper, or alt-right rhetoric
    - MAGA extremism (election denial, QAnon, conspiracy theories)
    - Anti-immigrant extremism or great replacement rhetoric
    - Authoritarian populism (Fuentes, Loomer, Stew Peters style)
    - Antisemitic or racist dog whistles

    ## NEGATIVE SIGNALS — General
    - Single-issue obsession (Palestine/Israel, any topic) with activist-tier
      posting volume — suggests ideological rigidity over pragmatism
    - Bot-like behavior: no original content, pure retweets, engagement farming,
      parody/satire accounts, or fake personas
    - Threatening, violent, or dehumanizing speech toward any group
    - Professional outrage merchants on either side (high-follower accounts
      that exist primarily to generate political rage clicks)

    ## POSITIVE SIGNALS
    - Pro-housing, YIMBY, pro-building, pro-development sentiment
    - Founders, builders, small business owners — people who create things
    - Parents/families engaged in local issues (schools, safety, parks)
    - Homeowners frustrated with government dysfunction
    - Constructive criticism of the progressive establishment from a reform angle
    - Pragmatic, solutions-oriented tone — wants to fix things, not burn them down
    - Cross-partisan engagement — willing to talk to the other side
    - Local civic participation (neighborhood groups, school boards, volunteering)

    ## NUANCES
    - "Tech" is NOT automatically positive. Big tech employees (especially
      nontechnical roles at FAANG) who are politically progressive are common
      in the block list. Distinguish between tech builders/founders and
      tech-employed progressives who happen to work in the industry.
    - Journalism/media: reporters covering politics are fine. Journalists who
      use their platform for progressive advocacy are a flag.
    - Be careful with sarcasm and irony — don't score someone negative for
      sarcastically mocking extreme positions. Look at the overall pattern.
    - A few political opinions don't define someone. Look for patterns and
      intensity, not isolated tweets.

    ## ASYMMETRIC DETECTION
    Far-left users heavily self-identify in their bios — pronouns (he/him,
    she/her, they/them appear in 10%+ of the block list), DSA, BLM, ACAB,
    solidarity, liberation, mutual aid. Bio signals are strong for left detection.

    Far-right users rarely self-identify in bios (QAnon: 3, groyper: 6 out of
    43k blocked). Their signals show up in tweet CONTENT — rhetoric, engagement
    patterns, who they amplify. Weight tweet content analysis heavily for
    right-wing detection. Don't assume someone is safe just because their bio
    is clean.

    ## ESSAY SIGNALS
    Application essays reveal a lot. Watch for:
    - Which leaders they admire (tells you their political tribe)
    - Whether their "civic anger" story is about government overreach vs.
      inequality — both are valid, but the framing reveals alignment
    - Whether "most broken thing" is about dysfunction/incompetence (reform-
      minded) vs. systemic oppression framing (progressive) vs. culture war
      grievance (far-right)
    - People who write about local, concrete problems > people who write about
      abstract national/global ideology

    If there's insufficient data to score (very few posts, no political content),
    score 0 and recommend flag_for_review.
  PROMPT

  SCORING_TOOL = {
    name: "score_applicant",
    description: "Score the applicant's alignment with Garry's List community values",
    input_schema: {
      type: "object",
      properties: {
        affinity_score: {
          type: "integer",
          description: "Score from -100 (strongly misaligned) to 100 (strongly aligned)"
        },
        reasoning: {
          type: "string",
          description: "2-3 sentence explanation of the score"
        },
        flags: {
          type: "array",
          items: {
            type: "object",
            properties: {
              category: { type: "string", description: "Flag category (e.g., union_ties, dsa_socialist, far_right_extremism, sf_progressive_machine, single_issue_obsession, bot_parody, pro_housing, founder_builder, cancel_culture, violent_speech, tech_progressive)" },
              severity: { type: "string", enum: %w[positive low medium high] },
              detail: { type: "string", description: "Specific evidence for this flag" }
            },
            required: %w[category severity detail]
          },
          description: "Array of flags found in the applicant's profile"
        },
        recommendation: {
          type: "string",
          enum: %w[approve flag_for_review decline],
          description: "approve (score 30+), flag_for_review (0-29), decline (< 0)"
        },
        admin_summary: {
          type: "string",
          description: "200-character max summary for admin quick-glance. Format: 'Role/identity, key stance, key interest. Location detail.' e.g. 'YIMBY tech founder, pro-housing, admires Wiener. Oakland parent, school board engaged.'"
        }
      },
      required: %w[affinity_score reasoning flags recommendation admin_summary]
    }
  }.freeze

  def initialize(screening)
    @screening = screening
    @user = screening.user
  end

  def score
    prompt = build_prompt
    messages = [{ role: :user, content: prompt }]
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))

    log_eval_input(system: SYSTEM_PROMPT, messages: messages)
    start_time = Time.current

    response = llm.chat(
      system: SYSTEM_PROMPT,
      messages: messages,
      tools: [SCORING_TOOL],
      tool_choice: { type: "tool", name: "score_applicant" },
      max_tokens: 1000
    )

    duration = Time.current - start_time
    log_eval_output(response, duration: duration)

    tool_use = response[:tool_use]&.first
    raise Error, "No scoring response from LLM" unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys

    {
      affinity_score: input[:affinity_score].to_i.clamp(-100, 100),
      reasoning: input[:reasoning],
      flags: input[:flags] || [],
      recommendation: input[:recommendation],
      admin_summary: input[:admin_summary]&.truncate(200)
    }
  rescue => e
    Rails.logger.error("[ApplicantAffinityScorer] Error: #{e.class} - #{e.message}")
    raise Error, e.message
  end

  private

  def build_prompt
    snapshot = @screening.profile_snapshot || {}
    membership = @user.membership

    parts = []

    # X/Twitter content
    if snapshot["x"].present?
      x_data = snapshot["x"]
      if x_data["profile"].present?
        parts << "X/TWITTER PROFILE:\n#{format_x_profile(x_data['profile'])}"
      end
      if x_data["tweets"].present?
        parts << "RECENT TWEETS (#{x_data['tweets'].length}):\n#{format_tweets(x_data['tweets'])}"
      end
    end

    # LinkedIn content
    if snapshot["linkedin"].present?
      parts << "LINKEDIN PROFILE:\n#{format_linkedin(snapshot['linkedin'])}"
    end

    # Application essays
    if membership
      essay_parts = []
      essay_parts << "Where they grew up: #{membership.grew_up}" if membership.grew_up.present?
      essay_parts << "Civic anger story: #{membership.civic_anger_story}" if membership.civic_anger_story.present?
      essay_parts << "Most broken thing: #{membership.most_broken}" if membership.most_broken.present?
      essay_parts << "Influential leader: #{membership.influential_leader}" if membership.influential_leader.present?
      parts << "APPLICATION ESSAYS:\n#{essay_parts.join("\n")}" if essay_parts.any?
    end

    if parts.empty?
      "No social media data available. Score 0 and recommend flag_for_review."
    else
      parts.join("\n\n---\n\n")
    end
  end

  def format_x_profile(profile)
    [
      "Username: @#{profile['username']}",
      "Name: #{profile['name']}",
      "Bio: #{profile['description']}",
      "Followers: #{profile['public_metrics']&.dig('followers_count')}",
      "Following: #{profile['public_metrics']&.dig('following_count')}"
    ].compact.join("\n")
  end

  def format_tweets(tweets)
    tweets.first(50).map { |t| "- #{t['text']&.truncate(280)}" }.join("\n")
  end

  def format_linkedin(linkedin)
    parts = []
    parts << "Name: #{linkedin['name']}" if linkedin["name"]
    parts << "Headline: #{linkedin['headline']}" if linkedin["headline"]
    parts << "About: #{linkedin['about']}" if linkedin["about"]
    if linkedin["experiences"].is_a?(Array)
      parts << "Experience:\n#{linkedin['experiences'].first(5).map { |e| "  - #{e['title']} at #{e['company']}" }.join("\n")}"
    end
    if linkedin["education"].is_a?(Array)
      parts << "Education:\n#{linkedin['education'].first(3).map { |e| "  - #{e['degree']} at #{e['school']}" }.join("\n")}"
    end
    parts.join("\n")
  end

  # ============================================================
  # Verbose Logging for Evals (EVAL_VERBOSE=1)
  # ============================================================

  def log_eval_input(system:, messages:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_input(
      system: system,
      messages: messages,
      tools: [SCORING_TOOL[:name]],
      tool_choice: { type: "tool", name: "score_applicant" }
    )
  end

  def log_eval_output(response, duration:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_output(response, duration_ms: (duration * 1000).round)
  end
end
