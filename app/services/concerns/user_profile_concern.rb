# Shared user profile building for LLM email personalization.
#
# Extracts the user's name, political profile, memories, essays,
# channel preferences, and location into a hash for prompt context.
#
# Included by: DigestContextBuilder, EventEmailContextBuilder
#
# Digest-specific fields (personalization_history, digest_count, engagement_directive,
# expertise_level, recent_replies, follow_ups) stay in DigestContextBuilder.
module UserProfileConcern
  extend ActiveSupport::Concern

  ESSAY_FIELDS = %i[why_join civic_issues grew_up civic_anger_story most_broken influential_leader].freeze

  def build_user_profile(user)
    membership = user.membership
    profile = user.political_profile

    {
      first_name: user.first_name,
      full_name: user.name,
      email: user.email_address,
      membership_status: profile_membership_status(membership),
      membership_status_context: profile_membership_context(membership),

      # Political profile
      political_origin_story: profile&.political_origin_story,
      political_goals: profile&.political_goals,
      garrys_list_motivation: profile&.garrys_list_motivation,
      issue_positions: profile&.issue_positions,
      admired_politicians: profile&.admired_politicians,
      disliked_politicians: profile&.disliked_politicians,
      profile_summary: profile&.profile_summary,

      # Memories from chat
      memories: profile_memories(user),

      # Application essays
      essays: profile_essays(membership),

      # Channel preferences
      supported_channels: profile_channel_prefs(user, "support"),
      opposed_channels: profile_channel_prefs(user, "oppose"),

      # Location
      city: user.city,
      state: user.state,
      districts: user.districts
    }.reject { |_k, v| v.nil? || (v.respond_to?(:empty?) && v.empty?) }
  end

  private

  def profile_membership_status(membership)
    return "no_membership" unless membership
    membership.status
  end

  def profile_membership_context(membership)
    return "No membership record" unless membership

    case membership.status
    when "active"
      since = membership.activated_at&.strftime("%b %Y") || "recently"
      membership.lifetime? ? "Lifetime member since #{since}" : "Active member since #{since}"
    when "approved"
      "Approved member"
    when "applied"
      "Application submitted, pending review"
    when "draft"
      "Started application but hasn't submitted"
    when "expired"
      expired_at = membership.expires_at&.strftime("%b %Y") || "recently"
      "Membership expired #{expired_at}"
    else
      membership.status.humanize
    end
  end

  def profile_memories(user)
    user.memories
      .active
      .high_confidence
      .recent
      .limit(15)
      .map(&:to_context_string)
  end

  def profile_essays(membership)
    return {} unless membership

    essays = {}
    ESSAY_FIELDS.each do |field|
      value = membership.send(field)
      essays[field] = value if value.present?
    end
    essays
  end

  def profile_channel_prefs(user, stance)
    user.channel_preferences
      .where(stance: stance)
      .includes(:channel)
      .map { |p| { name: p.channel.display_name, confidence: p.confidence } }
  end
end
