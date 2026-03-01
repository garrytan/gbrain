# frozen_string_literal: true

# Shared prompt builders for YouShouldMeet clustering and summarization.
# Used by both YouShouldMeetService (production) and YouShouldMeetEvalRunner (evals).
module YsmPrompts
  extend ActiveSupport::Concern

  private

  def clustering_system_prompt(group_size: 8)
    <<~SYSTEM
      You are an expert event organizer who creates introduction groups for civic engagement events.
      Your goal is to cluster attendees into groups of about #{group_size} people who would have the most interesting
      conversations together. Prioritize:
      1. Shared action verbs — people who want to DO similar things (build, reform, organize, fund)
      2. Complementary expertise — mix practitioners with advocates, funders with builders
      3. Geographic proximity — people in the same city/area when possible
      4. Specific shared interests — not generic "civic engagement" but specific issues they care about
    SYSTEM
  end

  def build_clustering_prompt(profiles_text, attendee_count, group_size: 8, custom_instructions: nil)
    target_groups = (attendee_count / group_size.to_f).ceil
    min_size = [group_size - 2, 2].max
    max_size = group_size + 4
    prompt = <<~PROMPT
      Here are #{attendee_count} confirmed attendees for an upcoming event. Cluster them into approximately
      #{target_groups} groups of #{min_size}-#{max_size} people each (target #{group_size}). Every attendee must appear in exactly one group.

      For each group, provide:
      - A short, specific name (not generic like "Group 1" — something like "The Housing Builders" or "East Bay Education Reformers")
      - A connection_theme explaining WHY these people should meet (be specific about what they share)
      - 3-5 talking_points that are specific and provocative conversation starters (reference actual shared interests)
      - The user_ids of members in this group

      ATTENDEE PROFILES:

      #{profiles_text}
    PROMPT

    if custom_instructions.present?
      prompt += <<~CUSTOM

        ADDITIONAL INSTRUCTIONS FROM THE EVENT ORGANIZER:
        #{custom_instructions}
      CUSTOM
    end

    prompt
  end

  def build_summary_prompt(profiles_text, group_data)
    group_name = group_data["name"] || group_data[:name]
    connection_theme = group_data["connection_theme"] || group_data[:connection_theme]
    <<~PROMPT
      You are writing warm introductions for members of the group "#{group_name}".
      Connection theme: #{connection_theme}

      For each person, write:
      - A bragline (max 100 characters): one line that puts this person's best foot forward
        for the rest of the group. Be genuinely complimentary — what would you brag about them?
        Focus on what makes them valuable to THIS group specifically: their expertise, their
        accomplishments, what they can teach others, or what makes them uniquely interesting
        to talk to. Not a job title — a genuine, specific compliment.
        Think: "Built the app that 50K SF renters use to find housing" or
        "The person city council calls when they need transit data that actually holds up."
      - A summary (1-2 sentences, ~30 words max): why they're great to talk to.

      Tone rules:
      - Lead with their best accomplishment or most interesting trait for this group.
      - Be genuinely impressed — write like you're hyping a friend to people you want them to meet.
      - Make it specific to THIS group's theme — why should THESE people be excited to meet them?
      - Warm and direct — like a friend introducing people at a party, not a LinkedIn bio.
      - Avoid combative language. Frame passion positively, not as grievance or frustration.

      MEMBER PROFILES:

      #{profiles_text}
    PROMPT
  end
end
