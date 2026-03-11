# Enriches profile_snapshot with conversation data and rescores the applicant.
# Triggered when a reply is received during conversational onboarding.
#
# Flow:
#   1. Load conversation thread
#   2. Extract reply data (issues, background, claims)
#   3. Enrich profile_snapshot with conversation data (pessimistic lock)
#   4. Call ApplicantScreeningService#rescore!
#   5. Append to score_history for sparkline
#   6. Chain ConversationIntelligenceJob if defined
#
# Usage:
#   OutreachRescorer.new(user).rescore!
#
class OutreachRescorer
  def initialize(user)
    @user = user
    @screening = user.applicant_screening
    @membership = user.membership
  end

  def rescore!
    return unless @screening && @membership

    conversation_data = extract_conversation_data
    enrich_profile_snapshot!(conversation_data)

    old_score = @screening.affinity_score

    ApplicantScreeningService.new(@user).rescore!
    @screening.reload

    append_score_history(old_score, @screening.affinity_score)

    # Chain conversation intelligence extraction
    ConversationIntelligenceJob.perform_later(@user.id) if defined?(ConversationIntelligenceJob)

    Rails.logger.info("[OutreachRescorer] User #{@user.id}: #{old_score} → #{@screening.affinity_score}")
    @screening
  end

  private

  def extract_conversation_data
    conversation_id = @membership.outreach_conversation_id
    return {} unless conversation_id

    replies = UserReply.where(conversation_id: conversation_id).order(:created_at)
    return {} unless replies.any?

    # Concatenate all reply bodies for data extraction
    reply_text = replies.map { |r| r.extracted_body || r.raw_body }.compact.join("\n\n")

    {
      "conversation_replies" => reply_text,
      "reply_count" => replies.count,
      "last_reply_at" => replies.last.created_at.iso8601,
      "conversation_id" => conversation_id
    }
  end

  # Enriches profile_snapshot with conversation data using pessimistic locking
  # to prevent concurrent write clobber from multiple reply processing jobs.
  def enrich_profile_snapshot!(conversation_data)
    return if conversation_data.blank?

    @screening.with_lock do
      snapshot = @screening.profile_snapshot || {}
      snapshot["conversation"] = (snapshot["conversation"] || {}).merge(conversation_data)
      @screening.update!(profile_snapshot: snapshot)
    end
  end

  def append_score_history(old_score, new_score)
    @screening.with_lock do
      history = @screening.score_history || []
      history << {
        "score" => new_score,
        "previous_score" => old_score,
        "delta" => new_score && old_score ? new_score - old_score : nil,
        "scored_at" => Time.current.iso8601,
        "trigger" => "outreach_reply"
      }
      @screening.update!(score_history: history)
    end
  end
end
