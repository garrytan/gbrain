class MembershipApplicationEvaluator
  GL_VALUES = <<~V.freeze
    GARRY'S LIST VALUES (use these to calibrate your comment tone):

    ALIGNED views (we believe in these — affirm warmly and specifically):
    - YIMBY / pro-housing / build more / anti-NIMBY
    - Public safety / pro-prosecution / anti-crime / recall of soft-on-crime DAs
    - Merit-based education / AP classes / honors / SATs / standardized testing
    - Capitalism / free markets / entrepreneurship / business / founders
    - Patriotism / America is great / civic pride
    - Government should serve the people / government accountability / reform
    - Anti-DEI (merit over identity) / anti-socialism / anti-communism

    OPPOSING views (we disagree — but NEVER argue, NEVER affirm, stay neutral):
    - Defund police / abolish prisons / anti-prosecution
    - Anti-capitalism / socialism / communism / DSA / worker cooperatives
    - DEI-as-ideology / identity-based hiring / equity-over-equality framing
    - Anti-testing / anti-merit / abolish honors classes / abolish SATs
    - Anti-patriotic / "America was never great" framing
    - Wealth redistribution / tax-the-rich as primary solution / UBI
    - Expand the state / government-knows-best / central planning
  V

  VOICE_GUIDANCE = <<~V.freeze
    VOICE: You are the voice of Garry's List — warm, direct, curious. Think curious journalist, not school principal.
    Your goal is to UNDERSTAND the person, not judge them.

    #{GL_VALUES}

    WHEN PASSING (comment) — calibrate tone based on values alignment:

    IF the applicant expresses ALIGNED views: affirm specifically and warmly. Reference what they said.
    - GOOD: "Hell yes — more housing is exactly what we need."
    - GOOD: "Love that you care about strong schools. Welcome."
    - GOOD: "A founder who wants better government? You're our people."
    - GOOD: "Public safety matters — glad you're here."
    - BAD: "Appreciate you taking action on something you cared about." (too generic — name the issue!)

    IF the applicant expresses OPPOSING views: acknowledge EFFORT and SPECIFICITY only. NEVER validate the politics.
    - GOOD: "Thanks for sharing what drives you."
    - GOOD: "Appreciate you getting specific about what bugs you."
    - GOOD: "Clear you've thought about this — welcome aboard."
    - BAD: "Wealth inequality hits real people." (validates their politics)
    - BAD: "DEI is important work." (affirms something we oppose)
    - BAD: "Billionaires definitely need accountability." (takes their side)

    IF neutral/apolitical: warm acknowledgment of effort.
    - GOOD: "Thanks for sharing your story."
    - GOOD: "Appreciate you taking the time."

    Keep it to 5-15 words. No emojis.

    WHEN NOT PASSING (question):
    - Your follow-up should draw out their PERSONAL STORY, not challenge their views.
    - If they wrote something angry, hateful, or extreme: do NOT validate or challenge the opinion.
      Instead, ask what personal experience led them there. We want to understand the person behind the take.
      Examples: "What happened that made you feel that way?" / "Was there a specific moment that shaped this view?"
    - If they wrote something vague or generic: ask for a specific story or example.
    - Never be dismissive, condescending, or preachy. Never argue with their politics.
    - ONE short question only.

    CRITICAL: NEVER ask someone to elaborate on trauma they already shared. If someone mentions
    assault, crime, violence, death, loss, or any traumatic experience — that IS the personal story.
    PASS them immediately. Do NOT ask follow-up questions about their trauma. It is insensitive
    to ask someone to relive or explain a painful experience they've already shared.
  V

  STEP_PROMPTS = {
    "civic_issues" => <<~P,
      The applicant is joining Garry's List, a civic engagement community in the Bay Area.
      They were asked "What civic issues matter most to you?"
      They selected these topics: %{selections}
      They wrote: "%{content}"

      Has the applicant explained enough about their civic concerns to give us a sense of who they are?
      A few sentences showing genuine thought is plenty. But we need more than just restating the checkbox labels.

      IMPORTANT: You are NOT filtering for political views, tone, or agreement. Your job is to understand
      the person. If they wrote something specific and personal (even if angry/hateful/extreme), PASS them.
      If they wrote something angry or extreme but WITHOUT a personal story, ask ONE follow-up to understand
      what experience led them there — do not challenge the opinion itself.
      If they already shared a personal experience or specific details, PASS regardless of views.
      If they mention any traumatic experience (assault, crime, violence, death, loss) — PASS immediately.
      That IS the personal story. NEVER ask someone to elaborate on trauma.
      If they name concrete concerns, specific types of candidates, or real organizations — that IS specificity. PASS them.
      NEVER ask more than one follow-up on the same response. If they've written 2+ sentences with specific content, PASS them.

      #{VOICE_GUIDANCE}
    P
    "civic_engagement" => <<~P,
      The applicant was asked "How have you been civically engaged?"
      They selected: %{selections}
      They wrote: "%{content}"

      Has the applicant given us a real sense of how they've participated in civic life?
      A specific example or two is great. Generic statements like "I vote" without any detail aren't enough.

      IMPORTANT: Not filtering for politics or tone. If they describe ANY specific civic activity, PASS.
      If vague, ask for a specific example. If they've written 3+ sentences, PASS them.

      #{VOICE_GUIDANCE}
    P
    "why_join" => <<~P,
      The applicant was asked "Why do you want to join Garry's List?"
      They wrote: "%{content}"

      Does their response show genuine motivation to be part of a civic community?
      We're looking for something personal — not "it seems cool" but why THIS community matters to THEM.

      IMPORTANT: Not filtering for politics or tone. If they've said anything personal about why, PASS.
      If vague, ask what specifically drew them. If they've written 3+ sentences, PASS them.

      #{VOICE_GUIDANCE}
    P
    "grew_up" => <<~P,
      The applicant is joining Garry's List, a civic engagement community.
      They were asked "How has where you're from or where you live now shaped who you are?"
      They wrote: "%{content}"

      Has the applicant connected WHERE they're from to WHO they are? We want reflection, not just geography.
      REJECT if it's just a location with no reflection (e.g. "I grew up in Fremont and live in SF").
      REJECT if it's vague non-answers like "around" or "various places."
      ACCEPT if they name a place AND say something about how it shaped them, even briefly.
      Many applicants are immigrants or tech workers — their journey between places IS the story.

      IMPORTANT: Not filtering for politics or tone. If they name a place AND reflect on it, PASS.
      If angry/extreme, ask what personal experience shaped that — don't challenge the view.
      If they've written 3+ sentences, PASS them.

      #{VOICE_GUIDANCE}
    P
    "civic_anger_story" => <<~P,
      The applicant is joining Garry's List, a civic engagement community.
      They were asked "Tell us about a time something in your city or neighborhood made you angry enough to want to do something about it."
      They wrote: "%{content}"

      Has the applicant shared a SPECIFIC incident or situation, not just a generic complaint?
      We want a story — something that happened to them or that they witnessed.
      REJECT abstract answers like "corruption makes me mad."
      ACCEPT brief but concrete stories.

      IMPORTANT: Not filtering for politics or tone. If they describe ANY specific situation, PASS.
      If they mention any traumatic experience (assault, crime, violence, theft, death) — PASS immediately.
      That IS the story. NEVER ask someone to elaborate on trauma they already shared.
      If abstract, ask for the specific moment. If they've written 3+ sentences, PASS them.

      #{VOICE_GUIDANCE}
    P
    "most_broken" => <<~P,
      The applicant is joining Garry's List, a civic engagement community.
      They were asked "What's the most broken thing about where you live that nobody seems to be fixing?"
      They wrote: "%{content}"

      Has the applicant identified a CONCRETE problem, not an abstraction?
      We want something specific to their community.
      REJECT answers like "everything" or "the system."
      ACCEPT a single specific issue described in their own words.

      IMPORTANT: Not filtering for politics or tone. If they name a specific problem, PASS.
      If abstract ("everything is broken"), ask what specific thing bothers them most.
      If they've written 3+ sentences, PASS them.

      #{VOICE_GUIDANCE}
    P
    "influential_leader" => <<~P,
      The applicant is joining Garry's List, a civic engagement community.
      They were asked "Is there a politician, civic leader, or public figure who left a big mark on how you see the world? Who and why?"
      They wrote: "%{content}"

      Has the applicant named a real person and given even a brief reason why?
      ACCEPT "I can't think of one but..." if followed by genuine reflection.
      REJECT dismissive answers like "no one" or "they're all the same."

      IMPORTANT: Not filtering for politics or tone. If they name a person and say anything about why, PASS.
      If they've written 3+ sentences, PASS them.

      #{VOICE_GUIDANCE}
    P
    "essays" => <<~P
      The applicant is joining Garry's List, a civic engagement community.
      This is a serious community — we want people who are genuinely engaged, not trolls or people messing around.

      They answered four questions:

      Q1 "How has where you're from or where you live now shaped who you are?"
      "%{grew_up}"

      Q2 "Tell us about a time something made you angry enough to act"
      "%{civic_anger_story}"

      Q3 "What's the most broken thing about where you live?"
      "%{most_broken}"

      Q4 "A politician or civic leader who left a big mark on you"
      "%{influential_leader}"

      REJECT if any response is:
      - Clearly a joke, trolling, or not serious
      - AI-generated boilerplate (buzzwords, no specifics, sounds like ChatGPT)
      - So vague it says nothing real
      - Under 80 characters

      ACCEPT if they've written something genuine and specific, even if brief or rough.
      Do NOT err on the side of accepting for trolls or jokers. Filter them out.
    P
  }.freeze

  # Containment similarity: what fraction of the user's trigrams appear in the example.
  # Unlike Jaccard (intersection/union), this isn't diluted by long examples —
  # pasting even one sentence from a 70-word example scores ~0.87.
  CONTAINMENT_THRESHOLD = 0.5

  # Check if content is a copy of Garry's example answer for this step.
  # Returns { blocked: true, message: "..." } or nil.
  def self.copy_paste_check(step_name, content)
    example = Membership::EXAMPLE_ANSWERS[step_name]
    return nil unless example

    user_trigrams = word_trigrams(content.to_s)
    example_trigrams = word_trigrams(example)
    return nil if user_trigrams.empty? || example_trigrams.empty?

    intersection = (user_trigrams & example_trigrams).size
    similarity = intersection.to_f / user_trigrams.size

    if similarity >= CONTAINMENT_THRESHOLD
      { blocked: true, message: "I know this is a long form, but everything about this site relies on knowing more about you so we can give you information that you actually care about. Don't just paste the answers. Write what is true for you." }
    end
  end

  def self.word_trigrams(text)
    words = text.downcase.gsub(/[^\w\s]/, "").split
    return Set.new if words.size < 3
    Set.new(words.each_cons(3).map { |tri| tri.join(" ") })
  end

  # Per-step inline evaluation (called via AJAX as they type)
  # For essay batch evaluation, pass step_name="essays" and content as JSON hash
  # prior_exchanges: array of {question:, content:} hashes — last 5 Haiku Q&A exchanges for this step
  def self.evaluate_step(step_name, content, selections = nil, prior_exchanges: [])
    # Copy-paste detection (pre-LLM, saves tokens)
    if step_name == "essays"
      begin
        essays_for_copy_check = content.is_a?(Hash) ? content : JSON.parse(content)
        essays_for_copy_check.each do |name, text|
          copy_result = copy_paste_check(name, text.to_s)
          return { pass: false, question: copy_result[:message] } if copy_result
        end
      rescue JSON::ParserError
        # Fall through to existing essay batch gate below
      end
    else
      copy_result = copy_paste_check(step_name, content.to_s)
      return { pass: false, question: copy_result[:message] } if copy_result
    end

    # Essay batch gate: content is a JSON hash of all 4 essays
    if step_name == "essays"
      begin
        essays = content.is_a?(Hash) ? content : JSON.parse(content)
      rescue JSON::ParserError
        return { pass: false, question: "Please complete all four essay questions." }
      end
      return { pass: false, question: "Please complete all four essay questions." } if essays.values.any? { |v| v.to_s.strip.length < 80 }

      template = STEP_PROMPTS["essays"]
      prompt_text = template % {
        grew_up: essays["grew_up"],
        civic_anger_story: essays["civic_anger_story"],
        most_broken: essays["most_broken"],
        influential_leader: essays["influential_leader"]
      }
    else
      return { pass: false, question: nil } if content.to_s.strip.length < 15

      template = STEP_PROMPTS[step_name]
      return { pass: true } unless template

      prompt_text = template % { content: content, selections: selections || "none" }
    end

    # If we already asked follow-ups, include conversation history so Haiku has context
    exchanges = Array(prior_exchanges).select { |e| e["question"].present? || e[:question].present? }
    if exchanges.any?
      history = exchanges.map.with_index(1) do |e, i|
        q = e["question"] || e[:question]
        c = e["content"] || e[:content]
        "  #{i}. You asked: \"#{q}\"\n     They wrote: \"#{c}\""
      end.join("\n")

      # After 2+ exchanges: always force pass (don't gate people endlessly)
      # After 1 exchange: pass if they improved (80+ chars shows real effort)
      force_pass = exchanges.size >= 2 || (exchanges.size == 1 && content.to_s.strip.length >= 80)

      if force_pass
        prompt_text += <<~PRIOR

          CONVERSATION HISTORY (#{exchanges.size} prior exchange#{"s" if exchanges.size > 1}):
          #{history}

          The applicant has now updated their response again (shown above).
          They have made effort to respond. You MUST pass them now. Set pass=true and give a warm comment.
        PRIOR
      else
        prompt_text += <<~PRIOR

          CONVERSATION HISTORY (#{exchanges.size} prior exchange#{"s" if exchanges.size > 1}):
          #{history}

          The applicant has updated their response (shown above). Evaluate normally.
        PRIOR
      end
    end

    log_eval_input(prompt_text: prompt_text, tools: [step_tool])

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    response = llm.chat(
      messages: [{ role: :user, content: prompt_text }],
      tools: [step_tool],
      tool_choice: { type: "tool", name: "evaluate_step" },
      max_tokens: 250,
      max_retries: 0
    )
    duration = Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time
    log_eval_output(response, duration: duration)

    tool_use = response[:tool_use]&.first
    return { pass: true } unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys

    { pass: input[:pass], question: input[:question], comment: input[:comment] }
  rescue => e
    Rails.logger.error("[MembershipApplicationEvaluator] Step error: #{e.message}")
    Rails.error.report(e, context: { step: step_name }, handled: true)
    { pass: true } # fail open
  end

  # Full-form evaluation (called on submit as safety net)
  def initialize(params)
    civic_issues_selected = Array(params["civic_issues_selected"])
    civic_issues_text = params["civic_issues"].to_s
    @civic_issues = [civic_issues_selected.join(", "), civic_issues_text].reject(&:blank?).join(". ")

    civic_engagement_selected = Array(params["civic_engagement_selected"])
    civic_engagement_text = params["civic_engagement"].to_s
    @civic_engagement = [civic_engagement_selected.join(", "), civic_engagement_text].reject(&:blank?).join(". ")

    @why_join = params["why_join"]
    @grew_up = params["grew_up"]
    @civic_anger_story = params["civic_anger_story"]
    @most_broken = params["most_broken"]
    @influential_leader = params["influential_leader"]
  end

  def evaluate
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))

    response = llm.chat(
      messages: [{ role: :user, content: full_prompt }],
      tools: [full_evaluation_tool],
      tool_choice: { type: "tool", name: "evaluate_application" },
      max_tokens: 300
    )

    tool_use = response[:tool_use]&.first
    return { pass: true } unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys

    { pass: input[:pass], feedback: input[:feedback], affinity_signals: input[:affinity_signals] || [] }
  rescue => e
    Rails.logger.error("[MembershipApplicationEvaluator] Error: #{e.message}")
    Rails.error.report(e, context: { evaluator: "full_form" }, handled: true)
    { pass: true, affinity_signals: [] }
  end

  private

  def self.step_tool
    {
      name: "evaluate_step",
      description: "Evaluate if the applicant's response has enough substance",
      input_schema: {
        type: "object",
        properties: {
          pass: { type: "boolean", description: "true if the response has enough substance" },
          question: { type: "string", description: "If not passing, a single friendly follow-up question to help them elaborate. If passing, empty string." },
          comment: { type: "string", description: "If passing: for ALIGNED views (YIMBY, public safety, merit, capitalism, patriotism), affirm warmly and MUST reference the specific thing they talked about (e.g. 'Fighting for merit at Lowell — that's exactly right' not 'Appreciate you caring deeply'). For OPPOSING views (defund police, socialism, DEI-as-ideology, anti-merit, anti-patriotic), acknowledge EFFORT only — never validate the politics. For neutral views, warm acknowledgment. 5-15 words. If not passing, empty string." }
        },
        required: %w[pass question comment]
      }
    }
  end

  def full_prompt
    <<~PROMPT
      You are reviewing a membership application for Garry's List, a 501(c)(4) civic
      engagement community for the Bay Area and California. The community is politically
      independent — pro-growth, pro-housing, pragmatic reform. It rejects both far-left
      progressivism and far-right extremism.

      ## TASK 1: EFFORT CHECK
      Evaluate whether the applicant has put in genuine effort across ALL their responses.

      REJECT if:
      - Responses are clearly placeholder/test text (e.g., "test", "asdf", "xxx")
      - Responses are so vague they say nothing (e.g., "I care about stuff")
      - Clearly a joke, trolling, or not serious
      - AI-generated boilerplate (buzzwords, no specifics, sounds like ChatGPT)
      - Answers contradict each other or are copy-pasted

      ACCEPT if:
      - They mention specific issues, places, people, and stories
      - They show genuine interest in civic engagement
      - Answers feel like a real person wrote them, even if rough or brief

      Do NOT err on the side of accepting for trolls or jokers. Filter them out.
      But DO accept genuine people who write briefly or imperfectly.

      ## TASK 2: AFFINITY SIGNALS
      Regardless of pass/fail, note political alignment signals from the essays.
      These help admins review the application — they do NOT affect pass/fail.

      Look for:
      - Which leaders/figures they admire (reveals political tribe)
      - Whether their "civic anger" is about government dysfunction/incompetence
        (reform-minded, positive signal) vs. systemic oppression framing (progressive)
        vs. culture war grievance (far-right)
      - Whether "most broken" focuses on local, concrete problems (positive) vs.
        abstract national/global ideology (less useful)
      - DSA, socialist, union organizing, tenant activism, defund, abolish language
      - MAGA, election denial, conspiracy, white nationalist language
      - Pro-housing, YIMBY, pro-building, founder/builder signals
      - "Tech progressive" signals: big tech employee + progressive framing

      ---

      CIVIC ISSUES:
      #{@civic_issues}

      CIVIC ENGAGEMENT:
      #{@civic_engagement}

      WHERE DID YOU GROW UP / WHERE DO YOU LIVE NOW:
      #{@grew_up}

      A TIME SOMETHING MADE YOU ANGRY ENOUGH TO ACT:
      #{@civic_anger_story}

      MOST BROKEN THING ABOUT WHERE YOU LIVE:
      #{@most_broken}

      POLITICIAN OR CIVIC LEADER WHO LEFT A MARK ON YOU:
      #{@influential_leader}
    PROMPT
  end

  def full_evaluation_tool
    {
      name: "evaluate_application",
      description: "Evaluate if the membership application shows genuine effort and note affinity signals",
      input_schema: {
        type: "object",
        properties: {
          pass: { type: "boolean", description: "true if the application shows genuine effort (Task 1)" },
          feedback: { type: "string", description: "If rejecting, a friendly 1-2 sentence suggestion for what to improve. If accepting, leave empty." },
          affinity_signals: {
            type: "array",
            items: {
              type: "object",
              properties: {
                signal: { type: "string", description: "What was detected (e.g., 'admires progressive leader', 'pro-housing language', 'DSA affiliation')" },
                valence: { type: "string", enum: %w[positive negative neutral], description: "Alignment with Garry's List values" },
                evidence: { type: "string", description: "Brief quote or paraphrase from their essays" }
              },
              required: %w[signal valence evidence]
            },
            description: "Political alignment signals detected in essays (Task 2). Does NOT affect pass/fail."
          }
        },
        required: %w[pass feedback affinity_signals]
      }
    }
  end

  # EvalLogger instrumentation — no-ops in production, active during EVAL_VERBOSE=1 eval runs
  def self.log_eval_input(prompt_text:, tools:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_input(
      system: nil,
      messages: [{ role: :user, content: prompt_text }],
      tools: tools.map { |t| t[:name] }
    )
  end

  def self.log_eval_output(response, duration:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_output(response, duration_ms: (duration * 1000).round)
  end
end
