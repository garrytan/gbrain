# frozen_string_literal: true

require_relative "../support/eval_judge_tier"
require_relative "../support/eval_cost_tracker"

# EmailGmailLookJudge — gestalt LLM check that the rendered email HTML looks
# like it was composed and sent through Gmail web compose, not a marketing
# newsletter template.
#
# Deterministic regression patterns (padding, text-decoration: underline,
# DOCTYPE, custom pixel font-size, max-width: 600px container) are caught by
# the runner before this judge ever runs. The judge is the qualitative
# backstop for newsletter-y patterns we have not enumerated as regex rules
# (header logos, social icons, footer copyright, boxed brand chrome).
class EmailGmailLookJudge
  CRITERIA = {
    no_newsletter_chrome: {
      description: "The email body has no newsletter chrome: no centered logo, no social icons, no footer copyright, no boxed/branded container, no fixed-width marketing-template layout. Looks like a human typed it in Gmail.",
      weight: 1.0
    }
  }.freeze

  DEFAULT_THRESHOLDS = {
    no_newsletter_chrome: 0.7
  }.freeze

  def initialize(model: EvalJudgeTier.structural_model)
    @model = model
    @client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
  end

  def evaluate(test_case, result, criteria = {})
    thresholds = DEFAULT_THRESHOLDS.merge(criteria.transform_keys(&:to_sym))

    prompt = build_evaluation_prompt(test_case, result)
    response = call_judge(prompt)
    scores = parse_scores(response)

    failures = []
    scores.each do |criterion, score|
      threshold = thresholds[criterion] || 0.7
      if score < threshold
        failures << {
          criterion: criterion,
          score: score,
          threshold: threshold,
          description: CRITERIA[criterion]&.fetch(:description, "")
        }
      end
    end

    {
      passed: failures.empty?,
      scores: scores,
      failures: failures,
      raw_response: response
    }
  end

  private

  def build_evaluation_prompt(test_case, result)
    mailer_name = test_case["mailer"] || "unknown"
    action_name = test_case["action"] || "unknown"
    body_fragment = result[:body_fragment].to_s
    rendered_size = body_fragment.bytesize

    <<~PROMPT
      You are inspecting outgoing email HTML to determine whether it looks like a
      message a person composed and sent from Gmail's web compose, or whether it
      looks like a styled marketing newsletter / template.

      ## REFERENCE: Gmail-composed HTML

      A real Gmail compose message ships HTML shaped like this:

      ```
      <div dir="ltr" style="font-size:small;font-family:arial,helvetica,sans-serif;color:#000000">
        Hi Regular,
        <div><br></div>
        <div>This is the body. Some thoughts in plain prose.</div>
        <div><br></div>
        <div><a href="https://example.com/post" style="color: #1a73e8;">A linked headline</a></div>
        <div><br></div>
        <div>-g</div>
      </div>
      ```

      Properties:
      - No DOCTYPE, no <html>, no <body style>.
      - One <div dir="ltr"> wrapper with the Gmail-default font.
      - Content is <div> per line, <div><br></div> for blank lines.
      - Links carry only color: #1a73e8 (or rgb(17, 85, 204)).
      - No header logo, no social icons, no fixed-width container, no footer chrome.

      ## ANTI-REFERENCE: Newsletter / template HTML

      ```
      <body style="background-color: #F5F3F0; padding: 40px 20px;">
        <table width="600" align="center">
          <tr><td><img src="logo.png" width="200"></td></tr>
          <tr><td style="padding: 24px;">
            <h1 style="font-family: 'Fraunces', serif; font-size: 28px;">Big Headline</h1>
            <p>Body copy in a branded container.</p>
            <a href="..." style="display:inline-block;padding:12px 24px;background:#B04A32;color:#fff;text-decoration:none;border-radius:4px;">CTA button</a>
          </td></tr>
          <tr><td style="border-top: 1px solid #ccc; padding-top: 16px;">
            <img src="twitter.png"><img src="instagram.png"> © 2026 Garry's List
          </td></tr>
        </table>
      </body>
      ```

      Properties: fixed-width table layout, body background color, header logo,
      branded CTA buttons, social icons, footer copyright. This is what we are
      trying to AVOID.

      ## EMAIL UNDER REVIEW

      Mailer: #{mailer_name}##{action_name}
      Body fragment size: #{rendered_size} bytes

      ```html
      #{body_fragment}
      ```

      ## EVALUATION CRITERION (rate 0.0 to 1.0):

      **no_newsletter_chrome** (0.0-1.0):
      Does the email body avoid newsletter chrome?
      - 1.0: Looks like a human typed this in Gmail. No logo, no social icons, no
        fixed-width container, no boxed footer, no branded CTA buttons. Plain text
        with a few links and maybe inline bold or images.
      - 0.7: Mostly clean but has 1 stylistic flourish that nudges it toward
        newsletter (e.g., a slightly stylized header).
      - 0.4: Has multiple newsletter signals (logo OR container OR styled footer).
      - 0.0: Obvious marketing template.

      Embedded inline <img> from {{media:ID}} expansion is fine (Gmail compose
      supports inline images). What's not fine: a header logo block, a footer
      copyright, social icon strips, or boxed CTA buttons.

      Respond with ONLY a JSON object:
      {"no_newsletter_chrome": X}
    PROMPT
  end

  def call_judge(prompt)
    messages = [{ role: "user", content: prompt }]

    if defined?(EvalLogger)
      EvalLogger.llm_input(system: nil, messages: messages)
    end

    start_time = Time.current
    response = @client.messages.create(
      model: @model,
      max_tokens: 300,
      messages: messages
    )
    EvalCostTracker.record(@model, response.usage.input_tokens, response.usage.output_tokens) if defined?(EvalCostTracker)

    text = response.content.first.text
    duration = Time.current - start_time

    if defined?(EvalLogger)
      EvalLogger.llm_output(
        { content: text, usage: { input_tokens: response.usage&.input_tokens, output_tokens: response.usage&.output_tokens } },
        duration_ms: (duration * 1000).round
      )
    end

    text
  rescue => e
    Rails.logger.error("EmailGmailLookJudge API error: #{e.class}: #{e.message}")
    "{}"
  end

  def parse_scores(response)
    json_match = response.match(/\{[^}]+\}/)
    return {} unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    parsed.transform_values(&:to_f)
  rescue JSON::ParserError
    {}
  end
end
