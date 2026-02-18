namespace :inbox do
  REPLY_TEMPLATES = [
    "Thanks Garry, love the digest! The housing article was especially relevant to what's happening in my neighborhood right now.",
    "Hey, quick question - is there a way to get involved with the YIMBY advocacy you mentioned? I've been wanting to do more than just read about it.",
    "I appreciate the perspective but I think you're overlooking the displacement effects of rapid development. Not everyone benefits equally from new housing.",
    "This really resonated. My neighbor just got evicted from their rent-controlled apartment last month. The landlord is converting to condos. We need stronger protections.",
    "Great stuff as usual!",
    "Appreciate this, Garry. Keep it coming.",
    "Really interesting take on the school board situation. I've been following this closely as a parent in the district and your analysis matched what I'm seeing on the ground.",
    "Any chance you could cover what's happening with BART funding? The service cuts are really affecting my commute and I know a lot of members feel the same way.",
    "Love the newsletter but would be great to see more coverage of East Bay issues. Feels very SF-centric sometimes.",
    "Hi Garry, I'm a new member and still getting oriented. Is there a meetup coming up? Would love to connect with other members in person.",
    "Strong disagree on the mayoral endorsement. Breed has been a disaster for small businesses. Have you talked to any restaurant owners in the Tenderloin lately?",
    "Just wanted to say thanks for covering the supervisors vote last week. I testified at that hearing and it was good to see it get attention. The coverage was accurate and fair.",
    "Two things: 1) The transit piece was excellent, totally agree we need congestion pricing. 2) Can you do something on the fentanyl crisis? It feels like it's getting worse in SoMa.",
    "I work in housing policy and wanted to flag that the SB 423 analysis had a small error - the streamlining provision applies to projects over 10 units, not 5. Happy to chat more if helpful.",
    "Shared this with my whole team at work. We're a tech company in Mission Bay and a lot of us have been wanting to get more involved in local politics but didn't know where to start. This is exactly what we needed.",
  ].freeze

  RESPONSE_TEMPLATES = [
    "Great point. We're actually covering more of this in next week's digest - stay tuned.",
    "Thanks for sharing your experience. Stories like yours are exactly why we started Garry's List.",
    "Good question! Check out garryslist.org/chat - our AI can help you find local groups and upcoming events.",
    "Appreciate the feedback. We'll look into expanding our coverage there.",
    "Welcome aboard! We've got events coming up - keep an eye on the digest for details.",
    "Fair pushback. I think there's room for both perspectives here and we'll try to represent that better.",
    "Thanks for the correction - we'll update the post. Always appreciate members who know the details.",
    "Glad it resonated. If you want to get more involved, reply back and I can connect you with some folks.",
    "Really appreciate you sharing this with your team. Word of mouth is how we grow.",
    "That's a great suggestion for a future piece. Adding it to our editorial list.",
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

  desc "Create fake inbox replies for testing (default 10, pass count as arg)"
  task :seed, [:count] => :environment do |_t, args|
    count = (args[:count] || 10).to_i

    log_path = Rails.root.join("log/inbox_seed.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true

    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      log.call "═" * 60
      log.call "▶ INBOX:SEED"
      log.call "  Log file: #{log_path}"
      log.call "  Requested: #{count} fake replies"
      log.call "═" * 60

      # Find sent emails to reply to
      sent_emails = UserEmail.where(status: "sent")
                             .where(email_type: %w[digest welcome])
                             .where.not(sent_at: nil)
                             .includes(:user)
                             .order(sent_at: :desc)
                             .limit(count * 3)

      if sent_emails.empty?
        log.call "✗ No sent emails found. Run a digest or welcome email send first."
        next
      end

      # Filter out emails that already have replies to avoid duplicates
      existing_reply_email_ids = UserReply.where(user_email_id: sent_emails.map(&:id)).pluck(:user_email_id)
      candidates = sent_emails.reject { |e| existing_reply_email_ids.include?(e.id) }

      if candidates.empty?
        log.call "✗ All sent emails already have replies. Nothing to create."
        next
      end

      to_create = candidates.sample([count, candidates.size].min)
      log.call "  Found #{sent_emails.size} sent emails, #{candidates.size} without replies"
      log.call "  Creating #{to_create.size} fake replies"
      log.call "─" * 60

      created = 0
      with_draft = 0
      generating = 0
      no_draft = 0

      to_create.each_with_index do |email, index|
        user = email.user
        next unless user

        # Create the reply
        reply_body = REPLY_TEMPLATES.sample
        received_at = email.sent_at + rand(1..72).hours

        # Ensure parent email has conversation_id (old emails from before callback may not)
        email.update_column(:conversation_id, email.id) if email.conversation_id.nil?

        reply = UserReply.create!(
          user_email: email,
          user: user,
          raw_body: reply_body,
          extracted_body: reply_body,
          from_email: user.email_address,
          subject: "Re: #{email.subject || 'Your digest'}",
          message_id: "<sim-#{SecureRandom.hex(8)}@dev.garryslist.org>",
          in_reply_to: "<email-#{email.id}@#{AppConstants.reply_domain}>",
          to_addresses: ["email-#{email.id}@#{AppConstants.reply_domain}"],
          cc_addresses: [],
          processing_status: "processed",
          inbox_status: "needs_review",
          extracted_memories: MEMORY_TEMPLATES.sample(rand(1..3)),
          received_at: received_at
        )

        # Create response draft (60% generated, 20% generating, 20% none)
        roll = rand(100)
        draft_status = if roll < 60
                         "generated"
                       elsif roll < 80
                         "generating"
                       end

        if draft_status
          response_attrs = {
            user: user,
            email_type: "response",
            status: draft_status,
            in_response_to_reply: reply,
            conversation_id: email.conversation_id,
            user_context: {},
            post_data: {}
          }

          if draft_status == "generated"
            response_attrs[:generated_body] = RESPONSE_TEMPLATES.sample
            response_attrs[:generated_at] = received_at + rand(1..10).minutes
            response_attrs[:llm_model] = "claude-haiku-4-5-20251001"
            response_attrs[:input_tokens] = rand(300..800)
            response_attrs[:output_tokens] = rand(50..200)
            response_attrs[:llm_duration_ms] = rand(500..2000)
            with_draft += 1
          else
            generating += 1
          end

          UserEmail.create!(response_attrs)
        else
          no_draft += 1
        end

        created += 1
        pct = ((index + 1).to_f / to_create.size * 100).round(1)
        log.call "  → [#{index + 1}/#{to_create.size}] (#{pct}%) [UserReply:#{reply.id}] reply to [UserEmail:#{email.id}] for #{user.email_address}"
      end

      log.call ""
      log.call "═" * 60
      log.call "✓ INBOX:SEED COMPLETE"
      log.call "  Created #{created} replies (#{with_draft} with drafts, #{generating} generating, #{no_draft} no draft)"
      log.call "  View at: /admin/inbox"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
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
