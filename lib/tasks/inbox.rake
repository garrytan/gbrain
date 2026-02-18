namespace :inbox do
  # Multi-turn thread templates. Each is a sequence of (reply, response) volleys.
  # The last reply in each thread is the one needing review.
  # draft_status: "generated" | "generating" | nil (no draft)
  THREAD_TEMPLATES = [
    # ── Thread type 1: Simple welcome reply with draft ──
    {
      volleys: [
        {
          reply: "Thanks Garry! Really excited to be part of this community. The housing issue is close to my heart - I've been following the ADU battles in the Mission.",
          response: nil, # nil = this is the last reply, needs review
          draft_status: "generated",
          draft_body: "Great to have you! The ADU situation in the Mission is exactly the kind of thing we track. Our chat AI can help you find local YIMBY groups if you want to get involved.\n\n-Garry",
        },
      ],
      memories: [
        { "category" => "issue", "content" => "Interested in housing and ADU policy" },
        { "category" => "personal", "content" => "Lives in the Mission" },
      ],
    },

    # ── Thread type 2: Two-volley conversation, follow-up question ──
    {
      volleys: [
        {
          reply: "Hey Garry, great digest this week. Quick question - is there a way to get involved with the YIMBY advocacy you mentioned?",
          response: "Great question! Check out garryslist.org/chat - our AI can help you find local groups and upcoming events. YIMBY Action SF has a meeting next Thursday.\n\n-Garry",
          draft_status: nil,
        },
        {
          reply: "Thanks for the pointer! I went to the YIMBY Action meeting and it was great. Are there any Garry's List meetups coming up? Would love to meet other members.",
          response: nil,
          draft_status: "generated",
          draft_body: "Glad you made it to the YIMBY meeting! We're planning a member mixer next month - keep an eye on the digest for details. In the meantime, the chat is a great way to connect.\n\n-Garry",
        },
      ],
      memories: [
        { "category" => "civic", "content" => "Attended YIMBY Action SF meeting" },
        { "category" => "civic", "content" => "Wants to meet other Garry's List members" },
      ],
    },

    # ── Thread type 3: Disagreement thread, no draft yet ──
    {
      volleys: [
        {
          reply: "Strong disagree on the mayoral endorsement. Breed has been a disaster for small businesses. Have you talked to any restaurant owners in the Tenderloin lately?",
          response: "Fair pushback. I think Breed's record on small business is mixed - some good reforms but the Tenderloin situation is real. What specifically have you been seeing?\n\n-Garry",
          draft_status: nil,
        },
        {
          reply: "Three restaurants on my block have closed in the past year. The permitting process alone takes 6 months. Meanwhile the city keeps adding fees. The endorsement felt tone-deaf to people actually running businesses here.",
          response: nil,
          draft_status: nil, # no draft - needs manual response
        },
      ],
      memories: [
        { "category" => "personal", "content" => "Lives near the Tenderloin" },
        { "category" => "issue", "content" => "Concerned about small business permitting" },
      ],
    },

    # ── Thread type 4: Policy expert correction, generating draft ──
    {
      volleys: [
        {
          reply: "I work in housing policy and wanted to flag that the SB 423 analysis had a small error - the streamlining provision applies to projects over 10 units, not 5. Happy to chat more if helpful.",
          response: nil,
          draft_status: "generating",
        },
      ],
      memories: [
        { "category" => "issue", "content" => "Works in housing policy professionally" },
      ],
    },

    # ── Thread type 5: Long volley - engaged parent ──
    {
      volleys: [
        {
          reply: "Really interesting take on the school board situation. I've been following this closely as a parent in the district.",
          response: "Thanks! What are you seeing on the ground? The board dynamics have been wild this year.\n\n-Garry",
          draft_status: nil,
        },
        {
          reply: "The recall effort is gaining steam. Parents are frustrated with the focus on renaming schools instead of fixing the budget. My kid's school just lost two teachers.",
          response: "That tracks with what I'm hearing from other parents. We're planning a deep dive on the budget situation for next week's digest. Would you be willing to share your experience (anonymously if you want)?\n\n-Garry",
          draft_status: nil,
        },
        {
          reply: "I'd be happy to share our experience. Can I email you directly? Also, would be great if you could cover the PTA funding gap - we're doing bake sales to buy basic supplies.",
          response: nil,
          draft_status: "generated",
          draft_body: "Yes, please email me at garry@garryslist.org and we can set up a call. The PTA funding gap is a great angle - adding it to our editorial calendar.\n\n-Garry",
        },
      ],
      memories: [
        { "category" => "personal", "content" => "Parent with kids in SFUSD" },
        { "category" => "issue", "content" => "Concerned about school board and budget" },
        { "category" => "civic", "content" => "Willing to share experience for reporting" },
      ],
    },

    # ── Thread type 6: Short thanks, draft ready ──
    {
      volleys: [
        {
          reply: "Great stuff as usual! Shared this with my whole team.",
          response: nil,
          draft_status: "generated",
          draft_body: "Thanks! Word of mouth is how we grow. If your team wants to get more involved, have them check out garryslist.org.\n\n-Garry",
        },
      ],
      memories: [
        { "category" => "behavior", "content" => "Shares digest with coworkers" },
      ],
    },

    # ── Thread type 7: Transit coverage request ──
    {
      volleys: [
        {
          reply: "Any chance you could cover what's happening with BART funding? The service cuts are really affecting my commute.",
          response: "We're actually working on a transit piece right now. What lines/times are you seeing the worst cuts?\n\n-Garry",
          draft_status: nil,
        },
        {
          reply: "The Richmond-Millbrae line is brutal. Trains every 20 minutes during rush hour now. And the last train is at 9pm, which makes evening events impossible. A lot of us in the East Bay feel forgotten.",
          response: nil,
          draft_status: "generated",
          draft_body: "That's really helpful context. The East Bay service cuts are hitting hard - we'll make sure to include that perspective. Our transit piece should be in next week's digest.\n\n-Garry",
        },
      ],
      memories: [
        { "category" => "issue", "content" => "Follows transit and BART funding closely" },
        { "category" => "personal", "content" => "Commutes from East Bay" },
      ],
    },

    # ── Thread type 8: New member orientation, no draft ──
    {
      volleys: [
        {
          reply: "Hi Garry, I'm a new member and still getting oriented. Is there a meetup coming up? Would love to connect with other members in person.",
          response: nil,
          draft_status: nil,
        },
      ],
      memories: [
        { "category" => "civic", "content" => "Wants to get more involved in local politics" },
      ],
    },
  ].freeze

  MEMORY_TEMPLATES = [
    { "category" => "issue", "content" => "Cares about housing affordability" },
    { "category" => "issue", "content" => "Follows transit and BART funding closely" },
    { "category" => "issue", "content" => "Concerned about public safety in their neighborhood" },
    { "category" => "personal", "content" => "Parent with kids in public schools" },
    { "category" => "personal", "content" => "Works in tech in Mission Bay" },
    { "category" => "civic", "content" => "Testified at a Board of Supervisors hearing" },
    { "category" => "civic", "content" => "Wants to get more involved in local politics" },
    { "category" => "issue", "content" => "Concerned about fentanyl crisis in SoMa" },
    { "category" => "behavior", "content" => "Shares digest with coworkers" },
    { "category" => "issue", "content" => "Supports congestion pricing for transit funding" },
    { "category" => "personal", "content" => "Long-time resident, 10+ years in the city" },
    { "category" => "issue", "content" => "Works in housing policy professionally" },
  ].freeze

  desc "Create multi-turn inbox threads for testing (default 8, pass count as arg)"
  task :seed, [:count] => :environment do |_t, args|
    count = (args[:count] || 8).to_i

    log_path = Rails.root.join("log/inbox_seed.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      log.call "=" * 60
      log.call "# INBOX:SEED"
      log.call "  Log file: #{log_path}"
      log.call "  Requested: #{count} threads"
      log.call "=" * 60

      # Find sent emails to start threads from
      sent_emails = UserEmail.where(status: "sent")
                             .where(email_type: %w[digest welcome])
                             .where.not(sent_at: nil)
                             .includes(:user)
                             .order(sent_at: :desc)
                             .limit(count * 3)

      if sent_emails.empty?
        log.call "! No sent emails found. Run a digest or welcome email send first."
        next
      end

      # Filter out emails that already have replies
      existing_reply_email_ids = UserReply.where(user_email_id: sent_emails.map(&:id)).pluck(:user_email_id)
      candidates = sent_emails.reject { |e| existing_reply_email_ids.include?(e.id) }

      if candidates.empty?
        log.call "! All sent emails already have replies. Nothing to create."
        next
      end

      to_create = candidates.sample([count, candidates.size].min)
      templates = THREAD_TEMPLATES.shuffle

      log.call "  Found #{sent_emails.size} sent emails, #{candidates.size} without replies"
      log.call "  Creating #{to_create.size} multi-turn threads"
      log.call "-" * 60

      threads_created = 0
      total_replies = 0
      total_responses = 0
      total_drafts = 0

      to_create.each_with_index do |email, index|
        user = email.user
        next unless user

        template = templates[index % templates.size]

        # Ensure parent email has conversation_id
        email.update_column(:conversation_id, email.id) if email.conversation_id.nil?

        cursor_time = email.sent_at + rand(1..24).hours
        thread_replies = 0
        thread_responses = 0

        template[:volleys].each_with_index do |volley, vi|
          is_last_volley = (vi == template[:volleys].size - 1)

          # Create the reply
          reply = UserReply.create!(
            user_email: email,
            user: user,
            raw_body: volley[:reply],
            extracted_body: volley[:reply],
            from_email: user.email_address,
            subject: "Re: #{email.subject || 'Your digest'}",
            message_id: "<sim-#{SecureRandom.hex(8)}@dev.garryslist.org>",
            in_reply_to: "<email-#{email.id}@#{AppConstants.reply_domain}>",
            to_addresses: ["email-#{email.id}@#{AppConstants.reply_domain}"],
            cc_addresses: [],
            processing_status: "processed",
            inbox_status: is_last_volley ? "needs_review" : "responded",
            extracted_memories: is_last_volley ? template[:memories] : [],
            received_at: cursor_time,
            conversation_id: email.conversation_id
          )
          thread_replies += 1
          total_replies += 1

          cursor_time += rand(5..30).minutes

          if volley[:response]
            # Earlier volley: create a sent response
            response = UserEmail.create!(
              user: user,
              email_type: "response",
              status: "sent",
              in_response_to_reply: reply,
              conversation_id: email.conversation_id,
              generated_body: volley[:response],
              final_body: volley[:response],
              generated_at: cursor_time,
              sent_at: cursor_time + 1.minute,
              llm_model: "claude-sonnet-4-6-20250514",
              input_tokens: rand(300..800),
              output_tokens: rand(50..200),
              llm_duration_ms: rand(500..2000)
            )
            reply.update!(inbox_status: "responded")
            thread_responses += 1
            total_responses += 1

            cursor_time += rand(1..48).hours
          elsif volley[:draft_status]
            # Last volley with a draft
            draft_attrs = {
              user: user,
              email_type: "response",
              status: volley[:draft_status],
              in_response_to_reply: reply,
              conversation_id: email.conversation_id,
            }

            if volley[:draft_status] == "generated" && volley[:draft_body]
              draft_attrs[:generated_body] = volley[:draft_body]
              draft_attrs[:generated_at] = cursor_time
              draft_attrs[:llm_model] = "claude-sonnet-4-6-20250514"
              draft_attrs[:input_tokens] = rand(300..800)
              draft_attrs[:output_tokens] = rand(50..200)
              draft_attrs[:llm_duration_ms] = rand(500..2000)
              total_drafts += 1
            end

            UserEmail.create!(draft_attrs)
          end
          # If no response and no draft_status, this reply has no draft (needs manual response)
        end

        threads_created += 1
        pct = ((index + 1).to_f / to_create.size * 100).round(1)
        volley_count = template[:volleys].size
        log.call "  -> [#{index + 1}/#{to_create.size}] (#{pct}%) #{volley_count}-volley thread for #{user.email_address} (#{thread_replies} replies, #{thread_responses} sent responses)"
      end

      log.call ""
      log.call "=" * 60
      log.call "# INBOX:SEED COMPLETE"
      log.call "  #{threads_created} threads, #{total_replies} replies, #{total_responses} sent responses, #{total_drafts} drafts"
      log.call "  View at: /admin/inbox"
      log.call "=" * 60
    rescue => e
      log.call "! FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Delete all simulated inbox replies (message_id containing sim-*@dev)"
  task seed_clear: :environment do
    simulated = UserReply.where("message_id LIKE ?", "%@dev.garryslist.org>")
    count = simulated.count

    if count == 0
      puts "No simulated replies found."
      next
    end

    # Delete associated response emails first
    reply_ids = simulated.pluck(:id)
    response_count = UserEmail.where(in_response_to_reply_id: reply_ids).delete_all

    simulated.delete_all
    puts "Deleted #{count} simulated replies and #{response_count} response drafts."
  end
end
