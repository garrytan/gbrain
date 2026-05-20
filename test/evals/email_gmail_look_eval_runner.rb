# frozen_string_literal: true

require "yaml"
require "json"
require "digest"
require "fileutils"
require_relative "judges/email_gmail_look_judge"
require_relative "support/eval_logger"

# EmailGmailLookEvalRunner — render each user-facing mailer to HTML and
# assert the output looks like it was composed in Gmail's web compose, not
# a styled marketing newsletter.
#
# Two layers, in order:
#
#   1) DETERMINISTIC body-fragment checks (no API cost, no flakes). Catches
#      the known regression patterns: <!DOCTYPE>, <body style>, positive
#      padding, text-decoration: underline on <a>, pixel font-size like 14px,
#      max-width: 600px container, top-level <table>. Failing here surfaces
#      precise per-rule errors — no LLM ambiguity.
#
#   2) LLM gestalt judge (Sonnet via EmailGmailLookJudge). Only runs when
#      every deterministic check passes. Backstop for newsletter signals
#      that resist regex enumeration (header logos, social icons, branded
#      footers, marketing-template feel).
#
# Body fragment extraction: the layout (mailer_minimal.html.erb) appends an
# unsubscribe footer that legitimately contains <a> tags. We split the
# rendered HTML on the unique footer marker so the body rules don't
# false-trip on the layout's own footer.
class EmailGmailLookEvalRunner
  SUITE_NAME = "email_gmail_look"

  # Layout footer marker — the mailer_minimal layout opens its footer with
  # `<p style="font-size: 11px`. Everything before that marker is the body
  # fragment the rules target.
  FOOTER_MARKER = '<p style="font-size: 11px'

  # Body-fragment deterministic rules. Each is a tuple of
  # [name, regex, description]. Regex matches indicate a failure.
  BODY_RULES = [
    [:no_doctype, /<!DOCTYPE/i,
     "Body has <!DOCTYPE — Gmail compose ships a fragment, not a full HTML document"],
    [:no_html_tag, /<html[\s>]/i,
     "Body has <html> wrapper — Gmail compose ships a fragment"],
    [:no_body_tag, /<body[\s>]/i,
     "Body has <body> wrapper — Gmail compose ships a fragment"],
    [:no_link_underline, /text-decoration\s*:\s*underline/i,
     "Body has text-decoration: underline — Gmail compose relies on the client default underline, never sets it explicitly"],
    [:no_positive_padding, /padding\s*:\s*[1-9]/i,
     "Body has positive padding — Gmail compose has no body-level padding"],
    [:no_max_width, /max-width\s*:\s*\d+px/i,
     "Body has max-width container — newsletter-template pattern, not Gmail compose"],
    [:gmail_font_size, /font-size\s*:\s*(1[4-9]|[2-9]\d)px/i,
     "Body has pixel font-size — Gmail compose uses `font-size: small` keyword"]
  ].freeze

  class EvalResult
    attr_reader :name, :category, :passed, :failures, :rendered_html,
                :body_fragment, :judge_scores, :duration

    def initialize(name:, category:, passed:, failures: [], rendered_html: nil,
                   body_fragment: nil, judge_scores: nil, duration: 0)
      @name = name
      @category = category
      @passed = passed
      @failures = failures
      @rendered_html = rendered_html
      @body_fragment = body_fragment
      @judge_scores = judge_scores
      @duration = duration
    end

    def to_h
      {
        name: name,
        category: category,
        passed: passed,
        failures: failures,
        body_fragment_preview: body_fragment&.truncate(400),
        judge_scores: judge_scores,
        duration_ms: (duration * 1000).round
      }
    end

    def failure_message
      return "Passed" if passed

      failures.map do |f|
        case f[:type]
        when :deterministic
          "Deterministic check failed: #{f[:rule]} — #{f[:description]}\n  Matched snippet: #{f[:matched]}"
        when :quality_check
          "Gestalt judge failed: #{f[:criterion]} scored #{f[:score]} (threshold #{f[:threshold]})"
        else
          "#{f[:type]}: #{f[:error]}"
        end
      end.join("\n")
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/email_gmail_look")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        next if File.basename(file).start_with?("_")

        yaml = YAML.safe_load(File.read(file))
        yaml["file_path"] = file
        yaml["category"] ||= "email_gmail_look"
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case)
    @test_case = test_case
  end

  def run
    start_time = Time.current

    EvalLogger.start_persistent_log(@test_case["name"]) if EvalLogger.enabled?
    EvalLogger.step("Test case: #{@test_case['name']}")
    EvalLogger.step("Mailer: #{@test_case['mailer']}##{@test_case['action']}")

    rendered_html = render_mail
    body_fragment = extract_body_fragment(rendered_html)

    EvalLogger.step("Rendered HTML: #{rendered_html.bytesize} bytes")
    EvalLogger.step("Body fragment: #{body_fragment.bytesize} bytes")

    failures = []

    # Layer 1: deterministic body-fragment checks (fail fast)
    deterministic_failures = run_deterministic_checks(body_fragment)
    failures.concat(deterministic_failures)

    @judge_scores = nil

    # Layer 2: LLM gestalt judge — only when deterministic checks pass.
    # Set EVAL_SKIP_JUDGE=1 to run deterministic only (cheap regression check).
    if failures.empty? && ENV["EVAL_SKIP_JUDGE"] != "1"
      judge_result = run_judge(body_fragment)
      @judge_scores = judge_result[:scores]
      if @judge_scores.nil? || @judge_scores.empty?
        # Empty scores = API call failed or response unparseable. Treat as a
        # judge error rather than silently passing — silent-pass-on-API-error
        # is the exact bug pattern this eval suite is built to catch.
        failures << {
          type: :judge_error,
          error: "Judge returned no scores (API call failed or response unparseable). Check log/test.log for the error class."
        }
      else
        judge_result[:failures].each do |f|
          failures << f.merge(type: :quality_check)
        end
      end
    end

    duration = Time.current - start_time

    result = EvalResult.new(
      name: @test_case["name"],
      category: @test_case["category"],
      passed: failures.empty?,
      failures: failures,
      rendered_html: rendered_html,
      body_fragment: body_fragment,
      judge_scores: @judge_scores,
      duration: duration
    )

    EvalLogger.step("Result: #{result.passed ? 'PASS' : 'FAIL'}")
    EvalLogger.step("Failures: #{failures.size}")
    EvalLogger.close_persistent_log(passed: result.passed, failures: result.failures)

    result
  end

  private

  # Build a real ActionMailer message for the configured mailer/action.
  # Uses real DB records (UserEmail/DigestEmail) to mirror what the mailer
  # actually sees in production. Records are wrapped in a transaction that
  # rolls back at the end of the test, so the DB stays clean.
  def render_mail
    case @test_case["mailer"]
    when "DigestMailer"
      digest_email = build_digest_email
      DigestMailer.digest(digest_email).html_part.body.to_s
    when "UserMailer"
      user_email = build_user_email
      action = @test_case["action"].to_sym
      mail = UserMailer.public_send(action, user_email)
      mail.html_part.body.to_s
    else
      raise ArgumentError, "Unknown mailer: #{@test_case['mailer']}"
    end
  end

  def build_digest_email
    user = test_user
    DigestEmail.create!(
      user: user,
      digest_run: ensure_digest_run,
      status: "generated",
      generated_subject: @test_case["subject"] || "Test digest subject",
      generated_body: @test_case["body"],
      user_context: { first_name: user.name.to_s.split.first }.to_json,
      post_data: { top_posts: [] }.to_json,
      email_type: "digest"
    )
  end

  def build_user_email
    user = test_user
    email_type = @test_case["action"]

    attrs = {
      user: user,
      email_type: email_type,
      status: "approved",
      generated_subject: @test_case["subject"] || "Test #{email_type} subject",
      generated_body: @test_case["body"],
      generated_at: 1.minute.ago
    }

    # `response` needs an inbound reply for the quoted-reply block.
    if email_type == "response"
      thread_root = UserEmail.create!(
        user: user,
        email_type: "outreach",
        status: "sent",
        generated_subject: "Original outreach",
        generated_body: "Original body.",
        generated_at: 1.day.ago,
        sent_at: 1.day.ago,
        sent_message_id: "<root-#{SecureRandom.hex(4)}@garryslist.org>"
      )
      reply = UserReply.create!(
        user_email: thread_root,
        user: user,
        inbox_status: "needs_review",
        raw_body: "Thanks for reaching out.",
        extracted_body: "Thanks for reaching out.",
        from_email: user.email_address,
        subject: "Re: Original outreach",
        to_addresses: ["email-#{thread_root.id}@reply.garryslist.org"],
        message_id: "<reply-#{SecureRandom.hex(4)}@mail.example.com>",
        processing_status: "processed",
        received_at: 1.hour.ago
      )
      attrs[:in_response_to_reply] = reply
      attrs[:conversation_id] = thread_root.id
    end

    UserEmail.create!(**attrs)
  end

  def test_user
    @test_user ||= User.find_by(email_address: "regular@example.com") ||
                   User.create!(
                     email_address: "regular@example.com",
                     password: "password",
                     name: "Regular User",
                     accepted_tos_at: Time.current
                   )
  end

  def ensure_digest_run
    @digest_run ||= DigestRun.create!(status: "pending", frequency: "weekly", audience: "all")
  end

  # Strip the layout footer so deterministic rules target only body content.
  # The layout footer has a known marker; everything before it is the body
  # fragment we care about. If the marker is absent (shouldn't happen, but
  # be defensive), return the full HTML so rules still run.
  def extract_body_fragment(html)
    idx = html.index(FOOTER_MARKER)
    return html if idx.nil?
    html[0...idx]
  end

  def run_deterministic_checks(body_fragment)
    failures = []
    BODY_RULES.each do |rule_name, regex, description|
      match = body_fragment.match(regex)
      next unless match

      # Special-case <table>: allow inside <blockquote class="gmail_quote">
      # (legitimate quoted-reply content from inbound HTML). We don't have a
      # <table> rule in BODY_RULES yet — see top-level table check below.

      failures << {
        type: :deterministic,
        rule: rule_name,
        description: description,
        matched: match[0].to_s.truncate(120)
      }
    end

    # Top-level <table> check: reject <table> only when it appears OUTSIDE
    # a <blockquote class="gmail_quote">. Strip blockquote content first.
    fragment_minus_quotes = body_fragment.gsub(
      %r{<blockquote class="gmail_quote".*?</blockquote>}m, ""
    )
    if (m = fragment_minus_quotes.match(/<table[\s>]/i))
      failures << {
        type: :deterministic,
        rule: :no_top_level_table,
        description: "Body has top-level <table> outside quoted-reply blockquotes — newsletter-template pattern",
        matched: m[0].to_s.truncate(120)
      }
    end

    failures
  end

  def run_judge(body_fragment)
    judge = EmailGmailLookJudge.new
    result_for_judge = { body_fragment: body_fragment }
    criteria_overrides = @test_case["criteria_overrides"] || {}
    raw = judge.evaluate(@test_case, result_for_judge, criteria_overrides)
    {
      scores: raw[:scores],
      failures: raw[:failures]
    }
  end
end
