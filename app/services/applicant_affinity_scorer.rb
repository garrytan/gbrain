# Scores membership applicant alignment with Garry's List community values.
#
# Two-phase architecture:
#
#   PHASE 0: PREPROCESSING (automatic, every applicant)
#   ┌───────────────────────────────────────────────────────┐
#   │ 1. ApplicationMemoryExtractor (Haiku)                 │
#   │    → extracts groups, politicians, issues from essays  │
#   │ 2. WebSearchService.search("[name] [city] politics")  │
#   │    WebSearchService.search("[org name]") if available  │
#   │ 3. Format as PUBLIC RECORD section in prompt          │
#   │                                                       │
#   │ Rescue all errors → score without web context         │
#   └──────────────────────┬────────────────────────────────┘
#                          │
#   PHASE 1: AGENTIC SCORING (ToolCallingLoop, max 4 iterations)
#   ┌──────────────────────▼────────────────────────────────┐
#   │ LLM reads: profile + essays + PUBLIC RECORD           │
#   │                                                       │
#   │ Tools: search_knowledge, search_web, score_applicant  │
#   │                                                       │
#   │ LLM flow: verify suspicious claims → score            │
#   │                                                       │
#   │ Fallback: forced single-shot if loop ends without     │
#   │   score_applicant (existing behavior)                 │
#   └───────────────────────────────────────────────────────┘
#
# Usage:
#   scorer = ApplicantAffinityScorer.new(screening)
#   result = scorer.score
#   # => { affinity_score:, reasoning:, flags:, recommendation:,
#   #      admin_summary:, web_search_results: }
#
class ApplicantAffinityScorer
  include ToolCallingLoop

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
    - Pro-natural-gender / gender-critical views, opposition to gender ideology
      in schools, opposition to medical transition for minors = neutral policy
      positions. Mainstream conservative views, not extremism.
    - Anti-Islam / criticism of Islam or Islamic immigration = neutral policy
      discussion, same as immigration restrictionism. Only flag when it crosses
      into calls for violence or eliminationist rhetoric against Muslims as people.

    ## POSITIVE SIGNALS — Culture War Conservative
    - Anti-CRT / anti-woke / anti-DEI activism = STRONGLY positive signal,
      equivalent weight to pro-housing/YIMBY. This is a core community value
      (merit over identity). Christopher Rufo's lane.
    - Anti-BLM / criticism of BLM movement or organization = positive signal.
      This is the INVERSE of the far-left "BLM activist" negative signal above —
      criticizing BLM is good, being a BLM organizer is bad.
    - Anti-woke culture war posting (criticizing DEI programs, campus activism,
      progressive overreach) = mildly positive. Standard center-right commentary
      that aligns with community values.
    - Conservative media consumption (Daily Wire, Michael Knowles, Ben Shapiro,
      Dana Loesch, Timcast, PragerU, Christopher Rufo) = mildly positive.
      Mainstream conservative voices, not extremist.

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
    - Conservative media figure calibration:
      Christopher Rufo = positive (anti-CRT champion, aligns with GL values)
      Michael Knowles, Ben Shapiro, Dana Loesch, Timcast = mildly positive
      (mainstream conservative voices)
      Jordan Peterson = neutral to mildly positive
      Tucker Carlson = neutral (large audience, not extremist)
      Only flag as negative when the PERSON amplified is in the far-right
      section (Fuentes, Loomer, Stew Peters, groyper accounts)
    - NIMBY nuance: NIMBYism is generally a negative signal (anti-housing is
      listed under far-left negatives). BUT some NIMBYs are otherwise aligned —
      pro-public-safety, merit-in-schools, anti-woke. If a NIMBY also has
      strong pro-public-safety AND merit-in-schools signals, they're tolerable
      (score neutrally on the housing question, let other signals carry).
      If a NIMBY lacks those redeeming qualities, score NIMBY as -30.
    - Prop 13 / pro-inheritance tax positions: mild negative (anti-growth,
      protects incumbents over new homeowners), but not a strong signal.
      Don't penalize heavily — these are common suburban conservative views.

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
      grievance (center-right, neutral to positive)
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

    ## VERIFICATION — PUBLIC RECORD

    If a PUBLIC RECORD section is included in the applicant data, it contains
    auto-searched web results about this applicant. Pay close attention to:

    - **Contradictions** between essays and public record. If they present
      themselves as moderate but the public record shows DSA organizing,
      progressive machine ties, or activist group leadership — flag it.
    - **Unverifiable claims**. If they say "I ran for city council" but no
      election records appear — note the discrepancy.
    - **Hidden affiliations** not mentioned in essays. Board memberships,
      activist groups, campaign involvement visible in public record but
      absent from their application.

    Use search_web for targeted follow-ups on specific claims the public record
    raises questions about. Use search_knowledge for Garry's List internal
    context about issues or politicians the applicant mentions.

    After you've finished researching, call score_applicant with your final
    assessment.
  PROMPT

  def initialize(screening)
    @screening = screening
    @user = screening.user
    @preprocessing_results = []
  end

  def score
    web_context = preprocess_web_context
    prompt = build_prompt(web_context: web_context)
    messages = [{ role: :user, content: prompt }]

    log_eval_input(system: SYSTEM_PROMPT, messages: messages)

    response = run_tool_loop(messages)
    tool_log = response[:tool_call_log] || []

    result = extract_score_from_loop(tool_log)
    result ||= fallback_single_shot_score(messages)

    result.merge(web_search_results: build_web_results_hash(tool_log))
  rescue => e
    Rails.logger.error("[ApplicantAffinityScorer] Error: #{e.class} - #{e.message}")
    raise Error, e.message
  end

  private

  # ─── ToolCallingLoop interface ───

  def tool_classes
    @tool_classes ||= [
      ChatTools::SearchKnowledgeTool,
      (ChatTools::WebSearchTool if WebSearchService.available?),
      ChatTools::ScoreApplicantTool
    ].compact
  end

  def loop_system_prompt
    SYSTEM_PROMPT
  end

  def loop_llm_client
    @llm_client ||= LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
  end

  def loop_user
    @user
  end

  def loop_max_iterations
    4
  end

  # ─── Phase 0: Preprocessing ───

  def preprocess_web_context
    memories = extract_memories_for_search
    queries = build_search_queries(memories)
    return nil if queries.empty?

    # Google (existing)
    if WebSearchService.available?
      max_searches = AppConstants.web_search[:max_preprocess_searches_per_applicant] || 2
      queries.first(max_searches).each do |query|
        result = WebSearchService.search(query, num_results: 3)
        @preprocessing_results << { query: query, source: "google", results: result[:results] } if result[:results].present?
      end
    end

    # Exa (complementary — different index, better for personal blogs/LinkedIn posts)
    preprocess_exa_search(queries.first)

    format_preprocessing_results
  rescue => e
    Rails.logger.warn("[ApplicantAffinityScorer] Preprocessing failed: #{e.class} - #{e.message}")
    nil
  end

  def preprocess_exa_search(query)
    return unless query.present?

    exa = ExaService.new
    results = exa.search(query: query, num_results: 3, category: nil)
    if results.any?
      formatted = results.map { |r| { title: r[:title], url: r[:url], content: r[:summary] || r[:text] } }
      @preprocessing_results << { query: query, source: "exa", results: formatted }
    end
  rescue ExaService::ApiKeyMissingError
    # Exa not configured — skip silently
  rescue => e
    Rails.logger.warn("[ApplicantAffinityScorer] Exa preprocessing failed: #{e.class} - #{e.message}")
  end

  def extract_memories_for_search
    return [] unless @user.membership

    # Run memory extraction (idempotent — skips if already done)
    memories = ApplicationMemoryExtractor.new(@user).extract!

    # If already extracted, load existing group/politician memories
    if memories.empty?
      source_context = "membership_application:#{@user.membership.id}"
      memories = @user.memories.where(
        source_context: source_context,
        category: %w[group politician]
      ).to_a
    else
      memories.select { |m| %w[group politician].include?(m.category) }
    end
  rescue => e
    Rails.logger.warn("[ApplicantAffinityScorer] Memory extraction failed: #{e.class} - #{e.message}")
    []
  end

  def build_search_queries(memories)
    queries = []

    name = extract_applicant_name
    if name.present?
      location = @user.membership&.location.presence || "San Francisco Bay Area"
      queries << "#{name} #{location} politics civic"
    end

    # Targeted search for elected officials / candidates
    if @user.elected_official? && @user.elected_official_office.present?
      queries << "#{name} #{[@user.elected_official_office, @user.elected_official_jurisdiction].compact.join(' ')}"
    end

    memories.each do |mem|
      content = mem.respond_to?(:content) ? mem.content : mem["content"]
      queries << content if content.present?
    end

    queries.compact.uniq
  end

  def extract_applicant_name
    snapshot = @screening.profile_snapshot || {}
    snapshot.dig("x", "profile", "name") || @user.name
  end

  def format_preprocessing_results
    return nil if @preprocessing_results.empty?

    parts = ["PUBLIC RECORD (auto-searched web results):"]
    @preprocessing_results.each do |search|
      source_label = search[:source] ? " [#{search[:source]}]" : ""
      parts << "\nSearch#{source_label}: \"#{search[:query]}\""
      search[:results].each_with_index do |r, i|
        parts << "  #{i + 1}. #{r[:title] || 'Untitled'}"
        parts << "     #{r[:content].truncate(300)}" if r[:content].present?
        parts << "     URL: #{r[:url]}" if r[:url]
      end
    end

    parts.join("\n")
  end

  # ─── Phase 1 result extraction ───

  def extract_score_from_loop(tool_log)
    score_call = tool_log.find { |t| t[:name] == "score_applicant" }
    return nil unless score_call

    input = score_call[:input]
    return nil unless input

    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys

    {
      affinity_score: input[:affinity_score].to_i.clamp(-100, 100),
      reasoning: input[:reasoning],
      flags: input[:flags] || [],
      recommendation: input[:recommendation],
      admin_summary: input[:admin_summary]&.truncate(200)
    }
  end

  def fallback_single_shot_score(messages)
    Rails.logger.info "[ApplicantAffinityScorer] Tool loop did not produce score, falling back to single-shot"

    response = loop_llm_client.chat(
      system: SYSTEM_PROMPT,
      messages: messages,
      tools: [ChatTools::ScoreApplicantTool.to_tool_definition],
      tool_choice: { type: "tool", name: "score_applicant" },
      max_tokens: 1000
    )

    log_eval_output(response, duration: 0)

    tool_use = response[:tool_use]&.first
    raise Error, "No scoring response from LLM (fallback)" unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys

    {
      affinity_score: input[:affinity_score].to_i.clamp(-100, 100),
      reasoning: input[:reasoning],
      flags: input[:flags] || [],
      recommendation: input[:recommendation],
      admin_summary: input[:admin_summary]&.truncate(200)
    }
  end

  # ─── Web results storage ───

  def build_web_results_hash(tool_log)
    agentic_searches = tool_log
      .select { |t| t[:name] == "search_web" }
      .map { |t| { query: t.dig(:input, "query") || t.dig(:input, :query), result_length: t[:result_length] } }

    {
      preprocessing: @preprocessing_results,
      agentic: agentic_searches
    }
  end

  # ─── Prompt building ───

  def build_prompt(web_context: nil)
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
      # v2 conversational onboarding: civic_issues is the short application text
      essay_parts << "Civic issues statement: #{membership.civic_issues}" if membership.civic_issues.present? && essay_parts.empty?
      parts << "APPLICATION ESSAYS:\n#{essay_parts.join("\n")}" if essay_parts.any?
    end

    # Elected official / candidate self-identification (positive signal — boost score)
    if @user.elected_official? && @user.elected_official_office.present?
      desc = [@user.elected_official_office, @user.elected_official_jurisdiction].compact.join(", ")
      parts << "ELECTED OFFICIAL / CANDIDATE (self-identified):\n#{desc}\nNote: This applicant has self-identified as an elected official or candidate. This is a strong positive signal, they have taken real civic action."
    end

    # Conversation thread from outreach (v2 conversational onboarding)
    if membership&.outreach_conversation_id.present?
      thread = membership.conversation_thread
      if thread.any?
        thread_text = thread.map do |msg|
          label = msg[:type] == :outbound ? "GARRY (outbound)" : "APPLICANT (reply)"
          "#{label}:\n#{msg[:body]}"
        end.join("\n\n")
        parts << "OUTREACH CONVERSATION:\n#{thread_text}"
      end
    end

    # Web search context from preprocessing
    parts << web_context if web_context.present?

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

  # ─── Eval logging ───

  def log_eval_input(system:, messages:)
    return unless defined?(EvalLogger)
    tool_names = tool_classes.map(&:name)
    EvalLogger.llm_input(
      system: system,
      messages: messages,
      tools: tool_names
    )
  end

  def log_eval_output(response, duration:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_output(response, duration_ms: (duration * 1000).round)
  end
end
