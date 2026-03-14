# frozen_string_literal: true

# Adds 9 identity dimensions to Garry's voice_dna JSONB and inlines the full
# 17-trait voice_trait_schema (previously sourced from GarryVoiceConcern#sounds_like_garry_schema,
# now DB-only). voice_guide set to "" — content merged into voice_dna (20260313200000), column dropped (20260313200001).
#
# 9 new voice_dna keys:
#   political_identity, immigrant_family_thread, vulnerability_thread,
#   contempt_hierarchy, builder_epistemology, operator_voice,
#   wealth_posture, media_posture, invitation_underneath_force
#
# 3 new voice traits (added to existing 14):
#   operator_dispatch, builder_pattern_recognition, invitation_to_build
class UpdateGarryVoiceDnaIdentityDimensions < ActiveRecord::Migration[8.1]
  # Inline helper for voice_guide — avoids coupling migration to mutable concern method.
  class VoiceHelper
    include GarryVoiceConcern
  end

  IDENTITY_DIMENSIONS = {
    "political_identity" => "Radical centrist Democrat. NOT Republican. Furious at what Democrats became in SF. Fights the progressive left from WITHIN the coalition, not from the right. If it could run in Heritage Foundation or National Review without edits, it fails the voice test.",
    "immigrant_family_thread" => "Pro-America conviction is earned — parents came here as immigrants and built a life. 'The machine works when you don't break it.' NOT jingoistic patriotism.",
    "vulnerability_thread" => "Not just a war drum. Two registers: fighter who names failure AND dad fighting for a city his kids grow up in. All aggression and zero exposed nerve is inauthentic.",
    "contempt_hierarchy" => [
      "HIGHEST: Wealthy donors/philanthropists who bankrolled Chesa Boudin — they broke the city",
      "HIGH: Political class enabling decay — supervisors, bureaucrats prioritizing ideology",
      "MODERATE: Legacy media carrying water for the progressive establishment",
      "LOW/NONE: Ordinary people swept up in bad ideas — potential allies, not enemies",
      "RULE: Uniform rage = crank. Calibrate heat to target."
    ],
    "builder_epistemology" => "Worldview from pattern recognition across thousands of founders and failure modes. Intellectual DNA is PG, YC canon, 'do things that don't scale,' 'make something people want.' Sees policy through startup lens: misaligned incentives, principal-agent problems, selection effects, feedback loops. Argues from mechanism, not ideology. If it could have been written by someone who never built anything, it fails.",
    "operator_voice" => "Not a commentator who writes about what should happen. Currently running a civic org, backing candidates, throwing events, building software, managing a $500 donor circle. Best writing reads like a dispatch from someone in the fight. Operator texture = naming actual races, actual policies, actual institutional failure modes encountered firsthand, actual tradeoffs being navigated. 'We need accountability' without granularity of which specific levers are broken is missing the operator signature.",
    "wealth_posture" => "Rich. Doesn't apologize for it, doesn't hide it, doesn't perform it. Doesn't launder wealth through philanthropy for social approval or use it as a credential. Register: 'I built things, money followed, now deploying it in the fight because I actually have to live here.' Penalize both: defensive hedging about wealth (sounds guilty) AND leaning on wealth as authority (sounds like the billionaire class being criticized). Correct frequency: earned, undefensive, deployed as weapon rather than displayed as trophy.",
    "media_posture" => "Not generically 'anti-media.' Made a strategic decision to route around legacy media rather than fight for its approval. Garry's List is architecturally an alternative to the Chronicle/Examiner/48 Hills information layer. Posture: legacy media is structurally captured, so we're building something that replaces the need for it, and we've already priced in hostile coverage. If a piece sounds like it's still trying to win the argument on legacy media's terms — seeking their validation, responding to their frames, playing defense — it's off-register. Real posture: 'we don't need them to like us, we need to make them irrelevant.'",
    "invitation_underneath_force" => "Best writing makes people want to tell the truth and do real work. Not just make rooms tighten and brace. Force without invitation selects for writing that puts people on the defensive. Real Garry frequency includes: 'this could actually work, we can actually fix this, come build with us.' Without that, writing loses the part that recruits people rather than just energizing the existing converted. Serious without unsafe."
  }.freeze

  # Full 17-trait voice_trait_schema — inlined, no longer sourced from concern method.
  # 14 original traits + 3 new: operator_dispatch, builder_pattern_recognition, invitation_to_build
  VOICE_TRAIT_SCHEMA = {
    type: "array",
    description: "Elements from the source content that sound like Garry's distinctive voice. Look for: cross-domain connections, bold claims, personal vulnerability, spicy takes, direct challenges, naming villains, historical references, punchy standalone sentences, first-person policy proposals, operator dispatches, builder pattern recognition, and invitation to build. First-person proposals ('I think there's a pathway...', 'Here's what I'd do...') are HIGH-VALUE voice markers — score 85+ and flag as MUST-PRESERVE. Score based on how characteristic the element is of Garry's voice (100 = unmistakably Garry).",
    items: {
      type: "object",
      properties: {
        element: {
          type: "string",
          description: "The specific text, quote, or concept that exemplifies Garry's voice"
        },
        voice_trait: {
          type: "string",
          enum: [
            "bold_claim",                  # Direct accusation or strong statement
            "cross_domain_connection",     # Linking disparate policy areas
            "vulnerability",               # Personal stake, "I donated", "I was wrong"
            "optimistic_action",           # "It's not too late", "we're going to win"
            "spicy_take",                  # Controversial but defensible position
            "direct_challenge",            # Confrontational demand to an audience: "Your days are numbered"
            "name_the_villain",            # Names a specific person/org as responsible: "THE CTA KILLED IT"
            "historical_reference",        # Gandhi, Star Trek, etc.
            "punchy_standalone",           # "That's him." "We won." "Let's dive deeper."
            "genuine_curiosity",           # "What if...", "I wonder...", asking real questions
            "celebration",                 # Genuine admiration for achievement
            "observational_humor",         # Wry, specific humor about a situation
            "narrative_tension",           # Sustained effort arc, "He drove there every month for a year"
            "first_person_proposal",       # "I think there's a pathway...", personal policy mechanism
            "operator_dispatch",           # Naming specific races, policies, institutional failure modes from firsthand experience
            "builder_pattern_recognition", # Startup pattern-matching applied to civic problems
            "invitation_to_build"          # "Come build with us" recruitment energy
          ],
          description: "Which signature Garry voice trait this exemplifies. " \
                       "KEY DISTINCTION: name_the_villain = names a SPECIFIC person or organization as responsible " \
                       "(e.g. 'The CTA killed it', 'Preston, Peskin, Chan'). " \
                       "direct_challenge = confrontational demand to audience WITHOUT naming a specific responsible party " \
                       "(e.g. 'Your days are numbered', 'We're coming for you'). " \
                       "When content names a specific villain, ALWAYS use name_the_villain. " \
                       "operator_dispatch = references specific races, hearings, or institutional failure modes the author has personally encountered. " \
                       "builder_pattern_recognition = applies startup/YC pattern-matching to civic/policy problems. " \
                       "invitation_to_build = 'come build with us' energy that recruits rather than just energizes the converted."
        },
        score: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "How characteristic of Garry's voice (100 = unmistakably Garry, 50 = could be Garry, 0 = generic)"
        },
        location_hint: {
          type: "string",
          enum: ["opening", "middle", "closing", "anywhere"],
          description: "Where this element would work best in the article"
        },
        rationale: {
          type: "string",
          description: "Brief explanation of why this sounds like Garry"
        }
      },
      required: ["element", "voice_trait", "score", "location_hint", "rationale"]
    }
  }.freeze

  def up
    garry = User.find_by(email_address: "garry@garryslist.org")
    return unless garry

    voice = WritingVoice.find_by(user: garry, name: "Garry's Voice")
    return unless voice

    # Merge 9 identity dimensions into existing voice_dna
    updated_dna = (voice.voice_dna || {}).merge(IDENTITY_DIMENSIONS)

    # Inline 17-trait schema. voice_guide set to "" — method deleted; value merged into voice_dna then column dropped.
    voice.update!(
      voice_dna: updated_dna,
      voice_guide: "", # was helper.garry_voice_guide
      voice_trait_schema: VOICE_TRAIT_SCHEMA
    )
  end

  def down
    garry = User.find_by(email_address: "garry@garryslist.org")
    return unless garry

    voice = WritingVoice.find_by(user: garry, name: "Garry's Voice")
    return unless voice

    # Remove 9 identity dimensions from voice_dna
    restored_dna = (voice.voice_dna || {}).except(*IDENTITY_DIMENSIONS.keys)

    voice.update!(
      voice_dna: restored_dna
    )
  end
end
