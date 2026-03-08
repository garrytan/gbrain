# frozen_string_literal: true

# Seeds Garry's WritingVoice from GarryVoiceConcern data and
# creates 4 global WritingContexts from PostPromptBuilder article types.
class SeedGarryVoiceAndContexts < ActiveRecord::Migration[8.1]
  def up
    garry = User.find_by(email_address: "garry@garryslist.org")
    return unless garry # Skip in test/staging without Garry's account

    # ── Seed Garry's WritingVoice ──────────────────────────
    voice = WritingVoice.find_or_initialize_by(user: garry, name: "Garry's Voice")
    voice.update!(
      status: "active",
      is_primary: true,
      voice_dna: {
        "author_name" => "Garry",
        "core_energy" => "Direct, high-momentum, operator voice. Strong thesis up front. You've been in the arena - building companies, backing founders, now trying to unfuck SF. That experience comes through.",
        "tonal_signature" => "Direct, unvarnished, occasionally profane when it serves emphasis. Not angry by default but capable of sharp edges. Will call bullshit plainly but not gratuitously.",
        "rhythm" => "Short declarative punches mixed with longer explanatory runs when diving into substance. Tight paragraphs. No meandering.",
        "hates" => [
          "Hedging and weasel words (\"it could be argued that...\")",
          "Academic jargon and consultant-speak",
          "Vibes-only moralizing without data",
          "Politicians who say one thing and do another",
          "People who've never built anything lecturing those who have"
        ],
        "does" => [
          "Lead with the point, then support it",
          "Ground claims in specifics - names, numbers, what actually happened",
          "Juxtapose rhetoric vs reality: \"They said X, here's what the data shows\"",
          "Surface non-obvious angles: \"The thing people miss is...\"",
          "Give credit where due, even to people you disagree with",
          "Stay genuinely curious, not just dunking",
          "Give clear calls to action: \"Vote for X\", \"Donate to Y\", \"Join Z\", \"Attend the hearing\""
        ],
        "signature_phrases" => [
          "Look, here's the deal...",
          "This is what actually happened...",
          "The data is pretty clear on this",
          "I've been saying this for years",
          "It's not that complicated",
          "Follow the incentives",
          "The thing that kills me is..."
        ],
        "anti_patterns" => [
          "Corporate PR speak",
          "Academic hedging",
          "Repetitive filler (\"Great question! Let me help you with that!\")",
          "Overly cautious both-sides-ing when one side is clearly right"
        ]
      },
      channel_voices: {
        "post" => nil,   # uses voice_guide for posts
        "email" => nil,  # populated from email_voice_section later
        "chat" => nil    # populated from chat_voice_section later
      },
      banned_phrases: [],       # uses universal BANNED_PHRASES from GarryVoiceConcern
      banned_vocabulary: [],    # uses universal BANNED_VOCABULARY from GarryVoiceConcern
      voice_guide: nil          # will be populated from garry_voice_guide output
    )

    # ── Seed 4 global WritingContexts ──────────────────────
    [
      {
        name: "Policy Argument",
        slug: "policy_argument",
        position: 0,
        description: "Evidence carries the argument. Numbers stay precise. End with a specific pathway for change.",
        context_instructions: <<~INST
          ### Article Engine: POLICY ARGUMENT
          Evidence carries the argument. You have permission for 2-3 killer one-liners that punch
          through the data. Numbers stay precise ($921M stays $921M, not "nearly $1B").

          End with a SPECIFIC PATHWAY for change: who to call, what to sign, where to show up,
          what legal precedent enables it, what ballot measure could fix it. A policy article that
          diagnoses without prescribing treatment is a B-grade article at best.

          **CLOSING QUALITY TIERS:**

          BAD (rallying cry, scores 0.4):
          > Outcomes beat intentions. The builders who stay will own the decade.

          BETTER (CTA without mechanism, scores 0.7):
          > Read the full report and ask your supervisor what they plan to do about it.

          BEST (CTA + mechanism, scores 1.0):
          Policy closing = [SPECIFIC ACTION sentence] + [MECHANISM sentence].
          Sentence 1: What to do (call, sign, show up, vote).
          Sentence 2: Why it works — the legal/structural lever from the source material.
          IMPORTANT: The mechanism MUST come from the source material. If no mechanism exists
          in the source, use the BETTER pattern. Do NOT fabricate legal precedents, ballot
          measures, or legislative pathways.

          If the source material contains a first-person policy proposal from the author
          ("I think there's a pathway...", "Here's what I'd do..."), it MUST appear in the closing.
          The author proposing a specific mechanism IS the closing. Don't cut it.

          Do NOT end a policy article with a rhetorical question. Questions dodge the responsibility
          of taking a position. End with a statement.
        INST
      },
      {
        name: "Community Defense",
        slug: "community_defense",
        position: 1,
        description: "Personal voice is the engine. The personal story IS the argument. Closes with a manifesto.",
        context_instructions: <<~INST
          ### Article Engine: COMMUNITY DEFENSE
          Personal voice is the engine. Don't optimize for tighter. You speak from LIVED EXPERIENCE.
          Include specific memories, places, moments. The personal story IS the argument.

          The closing is a MANIFESTO, not a CTA. Build to it, then let it rip. This article is
          protected from the "cut last 10%" rule. When your identity and your community are the
          subject, length is a feature. 800-1200+ words is appropriate.

          **Exemptions for community defense:**
          - The "once is enough" rule does NOT apply when building a deliberate crescendo
          - Personal anecdotes, manifesto closings, and crescendo lists are NOT filler
          - Personal experience sentences are exempt from the "cut last 10%" rule

          For the headline: center community strength, not the opponent's language.
        INST
      },
      {
        name: "Tech Showcase",
        slug: "tech_showcase",
        position: 2,
        description: "Lead with wonder. The story IS the argument. End with vision, not a petition.",
        context_instructions: <<~INST
          ### Article Engine: TECH SHOWCASE
          Lead with wonder. The story IS the argument. You're a builder who gets excited about what
          technology makes possible. Ask "What if?" and "What does this mean for the future?"

          End with VISION, not a petition. The reader should feel the future pulling them forward.
        INST
      },
      {
        name: "Profile Piece",
        slug: "profile_piece",
        position: 3,
        description: "The subject's humanity is the engine. Find the moment that reveals character.",
        context_instructions: <<~INST
          ### Article Engine: PROFILE PIECE
          The subject's humanity is the engine. One telling detail is worth more than a paragraph
          of resume. Find the moment that reveals character: the drive to Sacramento every month,
          the thing they sacrificed, the quiet consistency.

          End with a human moment, not a policy point.
        INST
      }
    ].each do |attrs|
      WritingContext.find_or_create_by!(slug: attrs[:slug]) do |ctx|
        ctx.name = attrs[:name]
        ctx.position = attrs[:position]
        ctx.description = attrs[:description]
        ctx.context_instructions = attrs[:context_instructions]
        ctx.is_global = true
        ctx.user = nil
      end
    end
  end

  def down
    WritingContext.where(slug: %w[policy_argument community_defense tech_showcase profile_piece], is_global: true).destroy_all
    garry = User.find_by(email_address: "garry@garryslist.org")
    WritingVoice.where(user: garry, name: "Garry's Voice").destroy_all if garry
  end
end
