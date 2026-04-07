class DigestWriterService
  include VerboseLogging
  include GarryVoiceConcern
  include LlmEmailWriter

  FALLBACK_SUBJECTS = {
    "daily" => "Today on Garry's List",
    "weekly" => "This week on Garry's List"
  }.freeze

  def initialize(user_email)
    @user_email = user_email
    @user = user_email.user
  end

  def generate!
    log "[DigestWriterService:#{@user_email.id}].generate! - starting for #{@user.name}"

    context = DigestContextBuilder.build(@user, post_catalog, action_group_catalog: action_group_catalog)
    if context.nil?
      log "[DigestWriterService:#{@user_email.id}].generate! - user not eligible, skipping"
      @user_email.update!(status: "skipped")
      return @user_email
    end

    # Negative-tier users get a static listing — no LLM, no personalization
    if @user.engagement_tier == :negative
      build_negative_tier_email(context)
      return @user_email
    end

    prompt = DigestPromptBuilder.new(
      user_context: context[:user_context],
      posts: context[:posts],
      special_instructions: @user_email.digest_run.special_instructions,
      apply_url: build_apply_url(context[:user_context]),
      frequency: @user_email.digest_run.frequency,
      writing_voice_id: @user_email.digest_run.writing_voice_id
    ).build

    # Store user context snapshot + enriched post data
    @user_email.update!(
      user_context: context[:user_context],
      post_data: { posts: context[:posts] },
      membership_status: context[:user_context][:membership_status]
    )

    # Call LLM via shared concern — pass HTTP-level timeout so the SDK
    # aborts before the job-level Timeout.timeout (which can't interrupt
    # native socket reads). 5s headroom for cleanup.
    result = call_email_llm(
      prompt,
      tool_name: "write_digest_email",
      expected_fields: [:subject, :body, :personal_references, :article_selections, :action_group_cta],
      channel: :digest,
      request_timeout: UserEmailGenerationJob::GENERATION_TIMEOUT - 5
    )

    if result["error"] || result[:error]
      handle_error(result["error"] || result[:error], context, prompt)
    else
      store_result(result, prompt)
    end

    @user_email
  end

  private

  def post_catalog
    run = @user_email.digest_run
    run.post_catalog || []
  end

  def action_group_catalog
    return nil unless FeatureFlag.enabled?(:digest_action_group_cta)

    url_opts = Rails.application.config.action_mailer.default_url_options || {}
    host = url_opts[:host] || "garryslist.org"
    protocol = url_opts[:protocol] || "https"

    # Single grouped count query instead of N+1
    member_counts = ActionGroupMembership
      .where(action_group_id: ActionGroup.active.select(:id))
      .group(:action_group_id).count

    ActionGroup.active.ordered.map do |group|
      {
        id: group.id,
        name: group.name,
        description: group.description,
        member_count: member_counts[group.id] || 0,
        url: "#{protocol}://#{host}/action_groups/#{group.id}"
      }
    end
  end

  def store_result(result, prompt)
    # Validate action_group_cta — strip if the LLM hallucinated a group name
    action_group_cta = result["action_group_cta"]
    group = nil
    if action_group_cta.is_a?(Hash) && action_group_cta["action_group_name"].present?
      group = ActionGroup.active.find_by("lower(name) = ?", action_group_cta["action_group_name"].to_s.downcase)
      action_group_cta = nil unless group
    end

    # Append server-side CTA block to the email body
    body = result["body"] || ""
    if action_group_cta.present? && group
      reason = action_group_cta["reason"].to_s.strip.truncate(200)
      reason = "your interests align" if reason.blank?
      body = append_action_group_cta(body, group, reason)
    end

    # Merge LLM's article_selections into the post_data saved earlier (which has enriched posts)
    existing_post_data = @user_email.post_data || {}
    merged_post_data = existing_post_data.merge(
      "article_selections" => result["article_selections"] || [],
      "action_group_cta" => action_group_cta
    )

    @user_email.update!(
      status: "generated",
      generated_subject: result["subject"],
      generated_body: body,
      personal_references: result["personal_references"] || {},
      post_data: merged_post_data,
      llm_prompt: result["llm_prompt"],
      llm_response: result["llm_response"],
      llm_model: result["llm_model"],
      input_tokens: result["input_tokens"],
      output_tokens: result["output_tokens"],
      llm_duration_ms: result["llm_duration_ms"],
      generated_at: Time.current
    )

    log "[DigestWriterService:#{@user_email.id}].generate! - success, subject: #{result['subject']}"
  end

  # Append the action group CTA block to the email body, inserted before the sign-off.
  # The CTA text and link are deterministic — the LLM only provides the "reason" clause.
  def append_action_group_cta(body, group, reason)
    url_opts = Rails.application.config.action_mailer.default_url_options || {}
    host = url_opts[:host] || "garryslist.org"
    protocol = url_opts[:protocol] || "https"
    group_url = "#{protocol}://#{host}/action_groups/#{group.id}"

    is_member = %w[active approved].include?(@user_email.membership_status)

    link_text = if is_member
      "[#{group.name} Action Group](#{group_url})"
    else
      apply_url = build_apply_url(@user_email.user_context&.symbolize_keys || {}) || "#{protocol}://#{host}/membership"
      "[Finish your application to become a Garry's List member](#{apply_url})"
    end

    cta_block = "Also big news - we're launching Action Groups, a way for members to meet up, " \
      "investigate issues they care about, and we help turn the findings into stories and " \
      "political change you want to see. You seem like a great fit for #{group.name} " \
      "because #{reason&.chomp('.')}.\n\n" \
      "Want to join for next week's meeting? -> #{link_text}"

    # Insert before the sign-off. The LLM always ends with "-Garry\nFounder, garryslist.org"
    # or similar. Match the specific sign-off pattern to avoid matching list item dashes.
    signoff_pattern = /\n-[A-Z][a-z]/
    idx = body.rindex(signoff_pattern)
    if idx
      before_signoff = body[0...idx]
      signoff = body[idx..]
      "#{before_signoff}\n\n#{cta_block}\n#{signoff}"
    else
      body.rstrip + "\n\n#{cta_block}"
    end
  end

  def build_apply_url(user_context)
    # Show pitch for users who haven't started or completed an application:
    # - no membership at all (legacy subscribers, users who never clicked apply)
    # - draft membership without TOS (started but didn't submit)
    # Returns the canonical display URL. The actual magic link is injected
    # at send time by DigestMailerHelper#inject_magic_link_tags.
    status = user_context[:membership_status]
    return nil unless status == "no_membership" || (status == "draft" && @user.accepted_tos_at.nil?)

    "https://garryslist.org/membership"
  end

  # Negative-tier users get a static listing email with no LLM call.
  # Saves user_context/post_data here because this exits before the normal save point (line 40).
  def build_negative_tier_email(context)
    log "[DigestWriterService:#{@user_email.id}].generate! - negative-tier user, building static listing"

    static = build_static_email_body(context[:user_context], context[:posts])

    @user_email.update!(
      status: "generated",
      user_context: context[:user_context],
      post_data: { posts: context[:posts] },
      membership_status: context[:user_context][:membership_status],
      generated_subject: static[:subject],
      generated_body: static[:body],
      generated_at: Time.current
    )
  end

  def handle_error(error, context, prompt)
    log "[DigestWriterService:#{@user_email.id}].generate! - falling back to static email"

    static = build_static_email_body(context[:user_context], context[:posts])

    @user_email.update!(
      status: "generated",
      generated_subject: static[:subject],
      generated_body: static[:body],
      error_message: error.to_s.truncate(500),
      generated_at: Time.current
    )
  end

  # Shared static email builder used by both negative-tier and error fallback paths.
  def build_static_email_body(user_context, posts)
    first_name = user_context[:first_name] || "there"
    posts = posts || []
    time_ref = @user_email.digest_run.frequency == "weekly" ? "this week" : "today"
    body_lines = ["Hi #{first_name} - here's what's happening #{time_ref} on Garry's List.\n"]

    posts.first(5).each do |post|
      title = post[:title] || post["title"]
      url = post[:url] || post["url"]
      body_lines << "- [#{title}](#{url})" if title && url
    end

    body_lines << "\n-Garry\nFounder, garryslist.org"

    {
      subject: FALLBACK_SUBJECTS[@user_email.digest_run.frequency] || FALLBACK_SUBJECTS["daily"],
      body: body_lines.join("\n")
    }
  end
end
