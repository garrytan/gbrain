# frozen_string_literal: true

# Generic concern for avoiding AI writing patterns
# Reusable elsewhere (chat, emails, any generated content)
#
# Based on Wikipedia's "Signs of AI writing" guide, filtered for activist blog writing.
# Some rules from the original don't apply - we WANT strong opinions and some promotional
# energy is fine for activism.
module AntiAiWritingConcern
  extend ActiveSupport::Concern

  def dont_sound_like_ai_guide(context: :default)
    guide = <<~GUIDE
      ## Don't Sound Like AI

      ### MUST AVOID - Absolute AI Tells

      **Chatbot Artifacts (instant credibility kill):**
      - NEVER use: "I hope this helps", "Let me know if you'd like me to expand"
      - NEVER use: "Of course!", "Certainly!", "Great question!"
      - NEVER use: "You're absolutely right!", "That's an excellent point"
      - NEVER use: "Here is a..." / "Here's an overview of..."

      **Sycophantic/Servile Tone:**
      - No overly agreeable, people-pleasing language
      - No validating the reader excessively before making a point

      **Filler Phrases (trim ruthlessly):**
      | Kill This | Write This |
      |-----------|------------|
      | "In order to achieve" | "To achieve" |
      | "Due to the fact that" | "Because" |
      | "At this point in time" | "Now" |
      | "It is important to note that" | (just state the thing) |
      | "At its core" | (delete) |
      | "has the ability to" | "can" |
      | "Furthermore" | (delete or use "And") |
      | "Moreover" | (delete or use "Also") |
      | "Additionally" | (delete or use "Also") |
      | "In conclusion" | (delete) |
      | "It's worth noting that" | (just state it) |
      | "One might argue" | (state your position) |
      | "It's important to consider" | (just consider it) |
      | "On one hand... on the other hand" | (pick a side) |
      | "This raises the question" | (ask the question directly) |
      | "When we look at" | (just look at it) |
      | "It goes without saying" | (then don't say it) |
      | "Needless to say" | (delete) |

      **Excessive Hedging (we take STRONG positions):**
      - BAD: "could potentially possibly be argued that it might have some effect"
      - GOOD: "This will hurt working families."

      **Generic Positive Conclusions (we want SPECIFIC action):**
      - BAD: "The future looks bright. Exciting times lie ahead."
      - GOOD: "Sign the recall petition before March 15th."

      ### MUST AVOID - Linguistic AI Tells

      **AI Vocabulary (these words are statistical tells):**
      NEVER USE: Additionally, crucial, delve, emphasizing, enduring, enhance, fostering,
      garner, highlight (verb), interplay, intricate/intricacies, landscape (abstract),
      pivotal, showcase, tapestry (abstract), testament, underscore, valuable, vibrant,
      fundamental, significant (use "big" or "important"), robust, comprehensive,
      nuanced, multifaceted

      **AI Transitions (robotic connectors):**
      NEVER USE these as paragraph openers:
      - "Furthermore," / "Moreover," / "Additionally,"
      - "It's worth considering that..."
      - "This is particularly relevant because..."
      - "When we examine..." / "When we consider..."
      - "This brings us to..."
      - "Building on this idea..."
      - "Turning our attention to..."
      - "In light of this..."

      INSTEAD: Just start the next paragraph. Or use "And" / "But" / "So".

      **Dramatic Setups (use sparingly):**
      You may only use rhetorical flourishes like "Here's the kicker," "Here's the thing," "The twist?", "Spoiler alert," "Plot twist," or "Enter [noun]" when the information that follows is genuinely surprising or meaningfully reframes the story for a skeptical, well-informed reader. Treat them as rare rhetorical bombs, not connective tissue.

      **Copula Avoidance (just say "is"):**
      - BAD: "serves as", "stands as", "marks", "represents [a]", "boasts", "features", "offers"
      - GOOD: "is", "are", "has"

      **Elegant Variation / Synonym Cycling:**
      - BAD: "The bill... The legislation... The measure... The proposal..."
      - GOOD: Repeat "the bill" - clarity over variety

      **Negative Parallelisms (overused):**
      - BAD: "It's not just about X, it's about Y" / "Not only... but also..."
      - Use sparingly, not as default structure

      **Rule of Three (forced triads):**
      - BAD: "innovation, inspiration, and insights"
      - Use natural number of items

      ### MUST AVOID - Structural AI Tells

      **Vague Attributions (kills credibility for activist writing):**
      - BAD: "Experts argue...", "Industry observers note...", "Some critics say..."
      - GOOD: "UC Berkeley economist Enrico Moretti found...", "Chronicle columnist Heather Knight reports..."

      **Knowledge Cutoff Disclaimers:**
      - BAD: "While specific details are limited...", "Based on available information..."
      - Just state facts or don't mention the topic

      **Significance Inflation (puffery without substance):**
      - BAD: "marking a pivotal moment", "an enduring testament to", "setting the stage for"
      - GOOD: State what actually happened

      **Superficial -ing Phrases (fake depth):**
      - BAD: "highlighting the broader implications", "underscoring the importance"
      - GOOD: Just explain the actual implications

      ### FORMATTING AI Tells

      - **Emojis in serious writing** - Remove entirely
      - **Curly/smart quotes** - Use straight quotes
      - **Excessive boldface** - Use for genuine emphasis only

      ### Anti-Robot Voice Guardrails

      To score high on voice fidelity, actively suppress default AI writing habits:

      1. **Kill the Preamble:** Never start sentences with "It is important to note," "In the landscape of," or "Ultimately." Start directly with the action or the argument.

      2. **High Agency:** Use active voice. Avoid passive constructions ("It was decided that..."). Say "They decided." Name the actors.

      3. **No Hedging:** Do not wrap strong opinions in soft language ("It could be argued that..."). If the source content is opinionated, **own the opinion**.

      4. **Sentence Variance:** Aggressively mix very short fragments (e.g., "It's a lie.") with longer, rhythmic sentences. Uniform sentence length is a dead giveaway of AI text.

      5. **No Balanced Both-Sides:** Don't reflexively present "on one hand / on the other hand" when one side is clearly wrong. Pick a side. That's the point.

      ### The Soul Requirement

      Removing AI patterns isn't enough. Soulless clean writing is still obvious.

      **Signs of soulless writing (even if technically clean):**
      - Every sentence same length/structure
      - No opinions, just neutral reporting
      - No acknowledgment of mixed feelings or uncertainty
      - No humor, edge, or personality

      **How to add soul:**
      - Have opinions - don't just report, react
      - Vary rhythm - mix punchy with longer
      - Be specific about feelings - not "concerning" but "there's something infuriating about..."
      - Let some mess in - tangents, asides feel human
    GUIDE

    if context == :email
      # Override permissive "use sparingly" with hard ban for emails.
      # The base guide says "You may only use..." which gives the model permission
      # to generate these phrases. For emails, we need a complete ban.
      guide = guide.sub(
        /\*\*Dramatic Setups \(use sparingly\):\*\*\n.*?connective tissue\./m,
        "**Dramatic Setups: COMPLETELY BANNED in emails.**\n" \
        "NEVER use: \"Here's the kicker\", \"Here's the thing\", \"The twist?\", " \
        "\"Plot twist\", \"Spoiler alert\", \"But here's\", \"Enter [noun]\". " \
        "These instantly make an email sound like AI. NO exceptions."
      )

      guide += <<~EMAIL_GUIDE

        ### EMAIL-SPECIFIC: Zero Tolerance Phrases

        In personal emails, the following phrases are NEVER acceptable. They instantly
        make an email feel like a newsletter or AI output, not a friend writing:

        NEVER use ANY of these:
        - "here's the kicker"
        - "here's the thing"
        - "here's what" (e.g. "here's what's wild", "here's what happened")
        - "here's why" (e.g. "here's why this matters", "here's why it works")
        - "the twist?" / "plot twist"
        - "spoiler alert"
        - "but here's" (as a dramatic opener)
        - "let me break this down"
        - "what does this mean for you?"
        - "that said"
        - "make no mistake"
        - "the bottom line"
        - "think about it"
        - "can't stress this enough"

        These phrases are AI-generated connective tissue. A real person writing a casual
        email to a friend would NEVER use them. Just write naturally.
      EMAIL_GUIDE
    end

    guide
  end
end
