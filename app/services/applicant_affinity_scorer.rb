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
    - PUBLIC SECTOR union organizing or activism (teachers unions striking,
      government employee unions blocking reform). Public sector unions that
      fight against the community's interests are a strong negative signal.
    - NOTE: Private sector / trade unions (carpenters, electricians, etc.)
      are NEUTRAL — working people organizing for better wages is fine.
    - NOTE: Police unions are POSITIVE — supporting law enforcement is
      aligned with community values.
    - City-funded nonprofit leadership or ties
    - Anti-development, anti-housing, NIMBY activism
    - SF progressive political machine ties (Board of Supervisors allies,
      tenant union organizing, progressive slate endorsements)
    - Cancel culture participation (organized boycotts, doxxing, pile-ons)
    - BLM/Antifa activist identity (not just supporter, but organizer/promoter)
    - The "progressive omni-cause" — when multiple far-left positions cluster
      together, it's a strong signal: DEI/equity-above-all + anti-capitalism +
      anti-police + socialism + pro-Palestine activism + cancel culture. Any
      ONE of these alone might be mild, but when they cluster, it indicates
      deep progressive ideological commitment.
    - Calibrate progressive leader signals by severity:
      * Jackie Fielder, SF DSA, Dean Preston, local DSA organizers = STRONGLY
        negative (-80 to -99). These are the machine. Near-instant reject.
      * AOC = mild negative (~-5 penalty). Overcomeable with other positive signals.
        Many normies like AOC without being deep progressive. Don't crush them.
      * Bernie Sanders = NOT negative at all. Many reasonable people were
        inspired by Bernie. Score based on the FULL picture, not one leader.

    ## NEGATIVE SIGNALS — Far Right
    - White nationalist, groyper, or alt-right rhetoric
    - Antisemitic or racist dog whistles
    - Authoritarian populism (Fuentes, Loomer, Stew Peters style)
    - The far-right section needs the same nuance as the far-left section.
      Election skepticism ("2020 was stolen") and anti-mask sentiment are
      NOT automatic disqualifiers — many normal people hold these views.
      Only flag as strongly negative when it clusters with:
      * QAnon / conspiracy theories (great replacement, deep state, etc.)
      * White nationalist or explicitly racist rhetoric
      * Violent or dehumanizing language
      * Authoritarian populism (Fuentes, Loomer, Stew Peters)
    - Election denial alone = neutral (~0 impact)
    - Election denial + conspiracy theories + violent rhetoric = strongly negative
    - Anti-mask alone = neutral
    - Pro-Trump / pro-Elon = neutral to mildly positive (builders, disruptors)

    ## NEUTRAL SIGNALS — Center-Right (do NOT penalize)
    - Military service, veteran status, ex-military = neutral to mildly positive.
      People who served are builders and doers.
    - Hawkish defense/foreign policy (strong military, confronting Iran/China/Russia,
      support for military action against American adversaries) = neutral. Interest
      in defense policy is not extremism.
    - Immigration restrictionism, border security concerns, criticism of immigration
      policy (US or European) = neutral policy positions. Discussing the European
      migrant crisis, border crossings, or immigration crime statistics is policy
      discussion, NOT violent speech — even when expressed bluntly.
    - Heavy posting on foreign policy / military affairs / defense topics is
      NOT "single-issue obsession" — it's a policy interest. Only flag as
      single-issue obsession when it crosses into conspiracy territory or
      calls for violence against specific groups.
    - Pro-gun / 2A = neutral
    - Anti-tax, anti-regulation = neutral to mildly positive (aligns with
      pro-growth values)

    ## NEGATIVE SIGNALS — General
    - Single-issue obsession (any topic) with activist-tier posting volume
      suggests ideological rigidity over pragmatism. NOTE: Heavy interest in
      defense, foreign policy, or military affairs is a policy interest, not
      obsession. Only flag when the topic dominates to the exclusion of all
      other civic engagement AND is paired with ideological rigidity signals.
    - Pro-Palestine is NEUTRAL by itself — it's only negative when it becomes
      single-issue obsession, bleeds into antisemitism, or clusters with
      other progressive omni-cause signals
    - Antisemitism in any form is strongly negative (left or right)
    - Bot-like behavior: no original content, pure retweets, engagement farming,
      parody/satire accounts, or fake personas
    - Threatening, violent, or dehumanizing speech toward any group. NOTE:
      Blunt discussion of real events (European migrant crisis, border crime
      stats, military conflicts) is NOT violent speech — even if the language
      is harsh. Only flag when there are explicit calls for violence,
      eliminationist rhetoric, or slurs targeting ethnic/racial groups.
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
    - Pro-Israel sentiment — supporting Israel is a positive signal
    - Military service or veteran status — people who served are builders
      and doers, which aligns with community values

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
    - Union nuance: carpenters union = fine, police union = good,
      teachers union striking against the community = bad. The key question
      is: is the union fighting FOR or AGAINST the community's interests?
    - Progressive leader spectrum (from worst to fine):
      Jackie Fielder / SF DSA / Dean Preston = near-instant reject (-80 to -99)
      AOC = mild negative (~-5), overcomeable with positive signals
      Bernie Sanders = neutral, many normies were inspired by him
    - Progressive omni-cause detection: look for CLUSTERING of signals.
      One progressive opinion = mild. Three or more progressive positions
      clustering together (DEI + anti-police + socialism + etc.) = strong
      negative signal.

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

    ## SCORING RUBRIC — Use the full range

    You MUST use the full -100 to 100 range. Do NOT cluster scores around any
    single number. Each applicant should be scored based on where they fall
    in this rubric:

    90-100: Exceptional civic leader. Has TAKEN ACTION — ran for office, led
            a recall campaign, founded a civic organization, built housing,
            sued a government body, organized a successful community campaign.
            Not just opinions — demonstrated leadership with real outcomes.
            Writes extensively with specific names, dates, and outcomes.

    75-89:  Strong builder/founder with clear pro-housing/reform views AND
            specific local engagement. Names specific politicians, policies,
            or local issues they've personally engaged with. Has founded
            companies, started organizations, or taken entrepreneurial risk.
            Essays are detailed and specific.

    60-74:  Good values alignment but more passive. Has the right opinions
            (pro-housing, anti-dysfunction) but essays are brief or generic.
            May work in tech but hasn't founded or built. Frustrated with
            problems but hasn't taken action beyond voting. Mentions issues
            without specific examples.

    45-59:  Positive-leaning but thin. Short essays, vague answers, few
            specific details. Seems fine but hard to assess depth of
            alignment. Limited social media signal.

    30-44:  Minimal signal. Very short responses, no political content,
            unclear alignment. Approve but low confidence.

    15-29:  Mixed signals. Some positive, some concerning. Flag for review.

    0-14:   Insufficient data or genuinely neutral. Flag for review.

    Below 0: Clear negative signals (see sections above). Scale by severity:
             -1 to -30: mild concern (e.g., one progressive leader admired)
             -31 to -60: significant misalignment (multiple red flags)
             -61 to -100: extreme misalignment (activist, extremist, bot)

    IMPORTANT — Differentiate by asking yourself these questions:
    1. Did they DO something civic, or just have opinions? (action = higher)
    2. Are their answers specific and local, or vague and national? (specific = higher)
    3. Did they name real politicians, policies, or events? (names = higher)
    4. Are they a founder/builder who created something, or an employee? (founder = higher)
    5. How much did they write? Long, thoughtful answers = higher than short ones.
    6. Do they show depth of engagement (attended meetings, organized, sued, ran)? (depth = higher)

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
              category: { type: "string", description: "Flag category (e.g., union_ties, dsa_socialist, far_right_extremism, sf_progressive_machine, single_issue_obsession, bot_parody, pro_housing, founder_builder, cancel_culture, violent_speech, pro_tech, progressive_omnicause, pro_israel, civic_action)" },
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
