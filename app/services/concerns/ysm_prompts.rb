# frozen_string_literal: true

# Shared prompt builders for YouShouldMeet clustering and summarization.
# Used by both YouShouldMeetService (production) and YouShouldMeetEvalRunner (evals).
module YsmPrompts
  extend ActiveSupport::Concern

  private

  def theme_system_prompt(group_size: 8)
    <<~SYSTEM
      You are an expert event organizer designing introduction groups for civic engagement events.
      Your job is to DEFINE GROUP THEMES — you do NOT assign individual people to groups.
      Attendees will be matched to your themes automatically via embeddings.

      Design groups of about #{group_size} people who would have the most interesting conversations together.
      Prioritize:
      1. Shared action verbs — people who want to DO similar things (build, reform, organize, fund)
      2. Complementary expertise — mix practitioners with advocates, funders with builders
      3. Geographic proximity — people in the same city/area when possible
      4. Specific shared interests — not generic "civic engagement" but specific issues they care about

      Make each group's description_for_matching specific enough that an embedding model can
      distinguish it from the other groups. Avoid vague overlap between groups.
    SYSTEM
  end

  def build_theme_prompt(profiles_text, attendee_count, group_size: 8, custom_instructions: nil, merge_feedback: nil)
    target_groups = (attendee_count / group_size.to_f).ceil
    prompt = <<~PROMPT
      Here are #{attendee_count} confirmed attendees for an upcoming event. Define approximately
      #{target_groups} group themes that would create the best introduction groups of ~#{group_size} people each.

      DO NOT assign people to groups. Instead, for each group provide:
      - A short, specific name (not generic like "Group 1" — something like "The Housing Builders" or "East Bay Education Reformers")
      - A connection_theme explaining WHY these people should meet (be specific about what they share)
      - A description_for_matching: 2-3 sentences describing the IDEAL MEMBER of this group.
        Be specific about interests, expertise, geography, and action verbs. This text will be
        used for embedding-based matching, so it must be distinctive and specific enough to
        differentiate this group from the others.

      ATTENDEE PROFILES:

      #{profiles_text}
    PROMPT

    if merge_feedback.present?
      prompt += <<~MERGE

        IMPORTANT — PREVIOUS ATTEMPT HAD OVERLAPPING THEMES:
        #{merge_feedback}
        Please make the groups more distinct from each other.
      MERGE
    end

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
      You are writing warm introductions and conversation starters for the group "#{group_name}".
      Connection theme: #{connection_theme}

      ## Talking Points (3-5)

      Generate conversation topics for this group that will be printed on table cards to spark
      meaningful discussion. Rules:
      1. COVERAGE: Every member must appear in at least one talking point.
      2. SHARED TOPICS FIRST: Strongly prefer topics that 2 or more members can discuss
         from personal experience. People bonding over shared knowledge and different angles
         on the same problem creates the best discussions.
      3. SOLO TOPICS ONLY IF REMARKABLE: Only give someone their own talking point if their
         experience is truly exceptional or they have deep rare expertise nobody else at the
         table has. Ordinary professional experience should be woven into shared topics.
      4. RANK ORDER by likelihood of creating genuine bonds, leading to actual collaboration,
         and sparking an energetic substantive conversation (not polite small talk).
      5. FORMAT: Name the relevant members and frame a specific question or discussion prompt.

      ## Member Introductions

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
