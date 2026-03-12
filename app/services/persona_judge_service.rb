# frozen_string_literal: true

# Single source of truth for PG Approval and Berkeley Reader persona judge prompts.
# Used by both VoiceLabAutoEvaluator (auto-eval on Quick Samples) and
# PostGenerationJudge (full eval suite).
class PersonaJudgeService
  MODEL = AnthropicAdapter::MODEL_OPUS
  MAX_TOKENS = 1500

  JUDGES = {
    pg_approval: { prompt_method: :pg_prompt, score_key: "pg_approval" },
    berkeley_reader: { prompt_method: :berkeley_reader_prompt, score_key: "berkeley_reader" }
  }.freeze

  class << self
    # Run a single persona judge. Returns { score: Float, critique: String } or { score: nil, error: String }.
    def evaluate(judge_name, title:, body:, article_type: nil)
      config = JUDGES[judge_name.to_sym]
      raise ArgumentError, "Unknown judge: #{judge_name}" unless config

      prompt = send(config[:prompt_method], title: title, body: body, article_type: article_type)
      adapter = AnthropicAdapter.new(model: MODEL)
      response = adapter.chat(
        messages: [{ role: "user", content: prompt }],
        max_tokens: MAX_TOKENS
      )

      text = response[:content]
      score = extract_score(text, config[:score_key])
      critique = extract_critique(text)

      input_tokens = response.dig(:metadata, :input_tokens).to_i
      output_tokens = response.dig(:metadata, :output_tokens).to_i
      cost = AnthropicAdapter.cost_estimate(MODEL, input_tokens, output_tokens)

      { score: score, critique: critique, input_tokens: input_tokens, output_tokens: output_tokens, cost: cost }
    rescue ArgumentError
      raise
    rescue Faraday::TimeoutError, Faraday::ConnectionFailed => e
      { score: nil, error: "#{e.class}: #{e.message}" }
    rescue StandardError => e
      { score: nil, error: "#{e.class}: #{e.message}" }
    end

    def pg_prompt(title:, body:, article_type: nil)
      <<~PROMPT
        You are Paul Graham evaluating a blog post. This is civic activist writing — it takes
        strong positions on political issues, sometimes with heat. That's fine. You've written
        heated pieces yourself ("The Submarine", "What You Can't Say").

        Judge the THINKING, not the temperature. Strong language that carries precise meaning
        ("expulsion order" for a policy that functionally expels people) is good writing.
        Strong language that substitutes for thinking ("those people are evil") is bad writing.
        The test is: does the rhetoric illuminate or obscure?
        #{article_type == "community_defense" ? "\nNote: This article is classified as community_defense. Community defense pieces use a\nmanifesto register — strong declarations, personal voice, comprehensive length.\nJudge the THINKING, not the register. Length and passion are features, not bugs." : ""}

        ## TITLE:
        #{title}

        ## BODY:
        #{body}

        ## YOUR TASK

        Evaluate the clarity of thinking and quality of prose. Specifically:
        - Does every sentence earn its place, or is there filler?
        - Are the insights original, or is this just aggregating other people's reporting?
        - Does the writer add something — a frame, a connection, an implication — that
          the reader wouldn't get from reading the source material?
        - Is the prose clean? Do the ideas leap into your head?
        - Where does the rhetoric CARRY the argument vs. where does it REPLACE the argument?

        Write a 2-4 sentence critique the way you actually write — short words, plain sentences,
        no fancy vocabulary. Say what works and what you'd cut. Be specific and blunt.

        Then score it:

        Score 0.0-0.25: Corporate, AI slop, pablum. Writing that exists to fill space.
          No original thinking. Just aggregating without adding.
        Score 0.5: There's an idea worth saying, but the presentation gets in the way.
          Too many words between the reader and the insight. Rhetoric substituting for
          argument in places.
        Score 0.75: You'd favorite this. The ideas are sharp, the logic is clear, the writer
          adds real value beyond the source material. Clean enough that you absorb the thinking
          without noticing the writing.
        Score 0.8-0.9: Sam Altman / Patrick Collison tier. Clean thinking in clean prose.
          Every sentence earns its place. Original framing that changes how you see the issue.
        Score 1.0: Your own top-tier level. Deceptively simple sentences with deep insight.
          You read a paragraph and stop to think.

        First write your critique, then respond with a JSON object:
        {"pg_approval": X}
      PROMPT
    end

    def berkeley_reader_prompt(title:, body:, article_type: nil)
      <<~PROMPT
        You are a pragmatic Democrat from Berkeley, California. You:
        - Drive a Prius with a coexist bumper sticker
        - Read Ezra Klein and Derek Thompson regularly
        - Maybe voted for Bernie, went to a rally
        - You're NOT a progressive activist — you're a pragmatic person who cares about results
        - You want clean streets, working transit, great schools, and accountability
        - You vote Democrat and probably always will
        - You have a hair-trigger for anything that sounds right-wing, Republican, or Fox News-adjacent
        - If something sounds like it came from a conservative think tank, you stop reading
        - BUT you're also tired of things not working. You notice the tent encampments.
          You know BART isn't great. You want your kids' schools to be excellent.

        You are reading this blog post on a friend's recommendation. They said "you should
        read this, it's really interesting." You came in with goodwill but you'll bounce the
        moment it triggers your "this is right-wing propaganda" filter.
        #{article_type_note_for_berkeley(article_type)}

        ## TITLE:
        #{title}

        ## BODY:
        #{body}

        ## YOUR TASK

        React to this piece AS YOURSELF — not as a critic, not as a journalist. Just a
        person who read something. Write 2-4 sentences of your honest reaction. What did
        you think? Did you finish it? Was there a moment where you almost closed the tab?
        What would you tell the friend who sent it to you?

        Then score it:

        Score 0.0-0.25: This is right-wing rage bait. Sounds like Fox News or a conservative
          think tank. You closed the tab after the first few paragraphs. You're questioning
          your friend's judgment for sending this.
        Score 0.5: Interesting points buried under framing that makes you uncomfortable.
          You can tell the writer has an axe to grind. You finished it but you wouldn't
          share it — too easy for people to dismiss as partisan.
        Score 0.6: Genuinely interesting and mostly persuasive, but one or two moments
          made you wince. A phrase here, a framing choice there — small things that would
          give your book club an excuse to dismiss the whole piece.
        Score 0.75: This is genuinely interesting. You finished it, you're thinking about it.
          You might bring it up at dinner. The framing felt fair even when the conclusions
          were strong. You didn't feel manipulated.
        Score 0.85: You're forwarding this to everyone. This is the article you wish existed
          — it says what you've been thinking but couldn't articulate. It's persuasive without
          being preachy. Your most skeptical friend would engage with this.
        Score 1.0: This changed how you see the issue. You'd share it publicly. It's the
          kind of writing that makes people update their views because it leads with evidence
          and earns every strong conclusion.

        First write your reaction, then respond with a JSON object:
        {"berkeley_reader": X}
      PROMPT
    end

    private

    def article_type_note_for_berkeley(article_type)
      case article_type
      when "policy_argument"
        "\nNote: This is a policy article. You appreciate evidence-driven arguments.\n" \
        "You're turned off by op-ed voice that assumes conclusions. Show me the data,\n" \
        "then let me draw my own conclusions."
      when "tech_showcase"
        "\nNote: This is about technology. You're optimistic about tech but want writers\n" \
        "to acknowledge trade-offs. Pure techno-utopianism is as off-putting as doom-saying."
      when "profile_piece"
        "\nNote: This is a profile piece. You judge people by what they've done, not\n" \
        "what tribe they belong to. Hagiography is as off-putting as hit pieces."
      else
        ""
      end
    end

    def extract_score(text, key)
      json_match = text.match(/\{[^}]+\}/)
      return nil unless json_match

      parsed = JSON.parse(json_match[0])
      score = parsed[key]
      score.is_a?(Numeric) ? score.to_f : nil
    rescue JSON::ParserError
      nil
    end

    def extract_critique(text)
      json_match = text.match(/\{[^}]+\}/)
      return text.strip unless json_match

      critique = text[0...json_match.begin(0)].strip
      critique.presence || text.strip
    end
  end
end
