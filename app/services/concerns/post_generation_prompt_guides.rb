# frozen_string_literal: true

# Shared prompt guidance for post generation phases
# Used by: PostResearchService (Phase 1), PostPromptBuilder (Phase 2)
#
# Contains reusable prompt snippets for:
# - Tweet embed mode guidance (expanded vs compact)
# - Media captioning rules
# - Citation/attribution rules
module PostGenerationPromptGuides
  extend ActiveSupport::Concern

  # Guidance for tweet embed mode selection
  def tweet_embed_mode_guidance
    <<~GUIDANCE
      **Tweet Embed Modes:**
      - `expanded` (default): Shows the tweet with media cards (images/videos visible)
      - `compact`: Hides media cards - use when the tweet's attached media would duplicate:
        - The featured image
        - Another inline media embed
        - Another tweet's expanded media

      **QUOTE TWEETS - CRITICAL:**
      When a tweet **quotes** another tweet (is_quote_tweet: true), the quoted tweet's content
      is shown INLINE inside the quoting tweet's embed. This happens regardless of mode.

      Therefore:
      - If you embed a quote tweet, the quoted content is ALREADY visible
      - DO NOT also include media from the quoted tweet as a separate {{media:ID}} embed
      - DO NOT embed the quoted tweet separately - it's already shown inside the quote

      **CRITICAL RULE - NO DOUBLE MEDIA:**
      When you embed a tweet, you must choose ONE of:
      - `expanded` mode (shows tweet WITH its image) - do NOT also use {{media:ID}} for that image
      - `compact` mode (hides image) + {{media:ID}} separately if you want a custom caption

      NEVER show both the tweet embed AND the same image separately. Pick one.
    GUIDANCE
  end

  # Guidance for media captioning
  def media_captioning_guidance
    <<~GUIDANCE
      **Media Captions:**
      Captions serve two purposes:
      1. **Explain what's shown** - Help readers understand the image
      2. **Connect to the thesis** - Explain why it matters to the article

      **BAD captions** (just describe the image):
      - "A photo of people at a city council meeting"
      - "Screenshot of the SF Chronicle headline"

      **GOOD captions** (add meaning + source):
      - "The contrast says it all: inherited wealth toasts champagne while working people build engines. This is the real class war playing out in California's tax debates. Image: AI-generated illustration"
      - "Board of Supervisors members vote 8-3 against the housing project. The same faces that claim to support affordable housing keep killing actual units. Photo: SF Chronicle"

      **Source attribution:** Always include the source:
      - From article: "Photo: SF Chronicle" or "Image: SFist"
      - From tweet: "Image: @garrytan tweet" or "Photo: @BillAckman"
      - AI-generated: "Illustration: AI-generated"
    GUIDANCE
  end

  # Guidance for inline citations
  def citation_guidance
    <<~GUIDANCE
      **INLINE CITATIONS (MANDATORY):**
      EVERY fact, statistic, or claim from source material MUST have an inline link.

      **The Rule:** If it's not common knowledge, LINK IT.
      - "$7.2 billion" → "[The Controller's report](url) found $7.2 billion..."
      - "287 days for a permit" → "permits now take [287 days](url)"
      - "25% vacancy rate" → "Planning is running at [25% vacant](url)"

      **Format options:**
      - Lead with source: `[The Chronicle reports](url) that...`
      - Inline link: `permits now take [287 days](url)`
      - Attribution phrase: `According to [the report](url), ...`

      **MINIMUM REQUIREMENT:**
      - If article/PDF content was provided → at least 3 inline citations
      - If only tweets → embed the tweets, no separate citations needed

      **CITING RELATED CONTEXT:**
      Statistics or claims from "Related Context" MUST link to the source URL provided.

      **NEVER DO THIS:**
      ❌ "The city has 25% vacancy in Planning." (no link - WHERE did this come from?)
      ❌ "According to sources, permits take 287 days." (vague - WHICH source?)

      **DO THIS:**
      ✅ "The city has [25% vacancy in Planning](https://sfcontroller.org/...)."
      ✅ "[The Controller's report](url) found permits now take 287 days."
    GUIDANCE
  end

  # Guidance for verbatim quote handling
  def verbatim_quote_guidance
    <<~GUIDANCE
      **VERBATIM QUOTES:**
      Content marked with `{{verbatim: "..."}}` tags MUST be used word-for-word.

      **ATTRIBUTION HIERARCHY:**
      1. If `source:` field present → attribute to that PERSON
         Example: `{{verbatim: "quote", source: "Jim Wunderman, Bay Area Council"}}`
         Output: Bay Area Council's Jim Wunderman said: "quote"

      2. If NO `source:` field → attribute to the ContentSource
         - Use publication name: "According to SPUR..."
         - Use byline if available: "The Chronicle's Heather Knight reports..."
         - Use organization: "A UC Berkeley study found..."

      **FORMAT:**
      - Person quotes: `{{verbatim: "quote", source: "Person Name, Title"}}`
      - Statistics/findings: `{{verbatim: "73% of millennials..."}}` (no source: field)

      NEVER leave a verbatim quote unattributed.
    GUIDANCE
  end

  # Guidance for notable figures
  def notable_figures_guidance
    <<~GUIDANCE
      **NOTABLE FIGURES - Feature Their Words:**
      If the content includes quotes/arguments from influential figures (Marc Andreessen, Elon Musk,
      prominent politicians, respected experts), their words should be:
      - Prominently featured with direct quotes
      - Given their own section if the quote is substantial enough
      - Used as anchor points in your argument
    GUIDANCE
  end

  # Build to crescendo structure guidance
  def crescendo_structure_guidance
    <<~GUIDANCE
      **BUILD TO A CRESCENDO:**
      Structure the article as a RISING TIDE that builds toward ACTION:
      1. Hook catches attention
      2. Early sections establish facts and stakes
      3. Middle sections deepen the argument with evidence
      4. Later sections raise the emotional stakes
      5. Closing is the CRESCENDO - the most powerful, action-compelling moment

      Don't let the energy peter out. Each section should build on the last.
    GUIDANCE
  end
end
