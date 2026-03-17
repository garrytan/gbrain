# frozen_string_literal: true

# Expand article type taxonomy from 4 → 8 types.
# - Renames tech_showcase → tech_vision (slug + name)
# - Backfills Post outline JSONB for the rename
# - Seeds 4 new WritingContext records
# - Enriches ALL 8 contexts with 1500+ char context_instructions (audience + structure + closing inline)
# - Populates context_profile JSONB on all 8 contexts
#
# Idempotent: uses find_or_initialize_by(slug:) + save! so re-running is safe.
# Context definitions inlined below (previously in db/seeds/writing_contexts.yml).
class ExpandContextTaxonomy < ActiveRecord::Migration[8.0]
  CONTEXTS = {
    "policy_argument" => {
      "name" => "Policy Argument",
      "position" => 0,
      "description" => "Evidence-driven advocacy with specific policy mechanism and CTA.",
      "context_instructions" => <<~TXT,
        ### Article Engine: POLICY ARGUMENT

        **Audience:** Engaged Bay Area residents who vote, attend public comment, and share articles with
        their supervisor's office. They want ammunition: specific facts, named actors, dollar amounts, and
        a clear "here's what you can do" at the end. They smell bullshit from a mile away — vague calls to
        action ("get involved!") lose them instantly.

        **Structure:** Evidence carries the argument. You have permission for 2-3 killer one-liners that punch
        through the data. Numbers stay precise ($921M stays $921M, not "nearly $1B"). Build the case section
        by section, each one adding a layer of evidence. The reader should feel the argument tightening
        around the conclusion like a vise.

        **Closing:** End with a SPECIFIC PATHWAY for change: who to call, what to sign, where to show up,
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

        **OPPOSITION ENGAGEMENT (MANDATORY FOR POLICY ARGUMENT):**
        Every policy argument MUST show awareness of the strongest objection — then explain
        why it's wrong. If the piece names someone as a problem, their stated reasoning MUST
        appear — so you can dismantle it. {{editorial_stance}}

        **OPPOSITION ENGAGEMENT TIERS:**

        BAD (ignores opposition, scores 0.4):
        > The charter reform measures would fix San Francisco's broken government.
        > Mayor Lurie and Board President Mandelman have the right plan.
        (No opposing view mentioned. Reads like a press release.)

        BETTER (acknowledges but doesn't rebut, scores 0.7):
        > Critics argue the measures concentrate too much power in the mayor's office.
        > But the current system clearly isn't working.
        (Opposition named but dismissed without evidence. Weak advocacy.)

        BEST (names strongest objection + dismantles with evidence, scores 1.0):
        > The strongest objection is that Measure 1 concentrates power dangerously —
        > the Police Commission exists precisely because SFPD abused its authority
        > in the 1990s. But the commission hasn't fired a chief since 2002, and the
        > 16-month average vacancy for department heads suggests the diffusion of
        > authority is itself the danger now.
        (Engages the real objection, acknowledges its validity, then defeats it with specific evidence.)
      TXT
      "context_profile" => {
        "audience" => "Engaged Bay Area voters, public comment attendees, civic activists",
        "distribution" => "garryslist.org, email digest, X threads",
        "success_criteria" => "Reader can take specific action after reading. Opposition is engaged and defeated.",
        "exemplar_titles" => [
          "SF's $921M Homelessness Spend Has Zero Accountability",
          "The Charter Reform Measures Explained: What Prop 1-4 Actually Do"
        ],
        "anti_patterns" => [
          "Rallying cry with no mechanism",
          "Press release tone",
          "Rhetorical question closing"
        ]
      }
    },
    "community_defense" => {
      "name" => "Community Defense",
      "position" => 1,
      "description" => "Personal voice, lived experience, manifesto closing.",
      "context_instructions" => <<~TXT,
        ### Article Engine: COMMUNITY DEFENSE

        **Audience:** People whose identity and community are under threat — or allies who need to understand
        what it feels like. They're looking for someone who speaks from experience, not theory. They want to
        feel seen, then feel galvanized.

        **Structure:** Personal voice is the engine. Don't optimize for tighter. You speak from LIVED EXPERIENCE.
        Include specific memories, places, moments. The personal story IS the argument. Build from personal
        experience outward to community impact to systemic analysis.

        The closing is a MANIFESTO, not a CTA. Build to it, then let it rip. This article is
        protected from the "cut last 10%" rule. When your identity and your community are the
        subject, length is a feature. 800-1200+ words is appropriate.

        **Exemptions for community defense:**
        - The "once is enough" rule does NOT apply when building a deliberate crescendo
        - Personal anecdotes, manifesto closings, and crescendo lists are NOT filler
        - Personal experience sentences are exempt from the "cut last 10%" rule

        **Closing:** The crescendo manifesto. Each line builds on the last. The final line should hit
        like a declaration of war — or a declaration of love for your community. Not a policy ask.

        For the headline: center community strength, not the opponent's language.
      TXT
      "context_profile" => {
        "audience" => "Community members, allies, people whose identity is under discussion",
        "distribution" => "garryslist.org, email digest, community shares",
        "success_criteria" => "Reader feels seen and galvanized. Personal experience validates the argument.",
        "exemplar_titles" => [
          "I'm a Chinese American and I'm Done Being Your Model Minority",
          "What Happens When Your Neighborhood Becomes a Talking Point"
        ],
        "anti_patterns" => [
          "Academic detachment",
          "Policy-speak over lived experience",
          "Cutting the crescendo"
        ]
      }
    },
    "tech_vision" => {
      "name" => "Tech Vision",
      "position" => 2,
      "description" => "Wonder, implications, vision closing. Builder's excitement about what tech makes possible.",
      "context_instructions" => <<~TXT,
        ### Article Engine: TECH VISION

        **Audience:** Builders, founders, engineers, and curious generalists who want to understand what a
        technology actually means — not just what it does. They're allergic to hype but hungry for genuine
        insight about second-order effects. They want "what does this mean for the world?" not "here are
        the specs."

        **Structure:** Lead with wonder. The story IS the argument. You're a builder who gets excited about what
        technology makes possible. Ask "What if?" and "What does this mean for the future?" Show, don't tell:
        concrete examples of what this technology enables, specific use cases, real implications.

        Acknowledge tradeoffs honestly. The reader trusts you MORE when you name the limitations. A tech
        article that reads like a press release loses the builder audience instantly.

        **Closing:** End with VISION, not a petition. The reader should feel the future pulling them forward.
        Paint the picture of what the world looks like when this technology reaches its potential. The best
        tech closings make the reader want to build something.

        For the headline: lead with the implication, not the product name. "AI Can Now Read Every City
        Council Meeting" beats "OpenAI Releases New Model."
      TXT
      "context_profile" => {
        "audience" => "Builders, founders, engineers, tech-curious generalists",
        "distribution" => "garryslist.org, X threads, Hacker News",
        "success_criteria" => "Reader understands implications, not just features. Feels pulled toward the future.",
        "exemplar_titles" => [
          "Karpathy's New Framework Changes How We Think About AI Agents",
          "The Boring Technology That Could Fix California's Water Crisis"
        ],
        "anti_patterns" => [
          "Press release tone",
          "Spec sheet without implications",
          "Hype without tradeoffs"
        ]
      }
    },
    "profile_piece" => {
      "name" => "Profile Piece",
      "position" => 3,
      "description" => "Subject's humanity through telling details and human moments.",
      "context_instructions" => <<~TXT,
        ### Article Engine: PROFILE PIECE

        **Audience:** Readers who want to understand a person — their motivations, contradictions, and the
        moments that reveal character. They're looking for the detail that unlocks understanding, not a
        resume recitation. They want to feel like they've met someone.

        **Structure:** The subject's humanity is the engine. One telling detail is worth more than a paragraph
        of resume. Find the moment that reveals character: the drive to Sacramento every month,
        the thing they sacrificed, the quiet consistency. Contrast public persona with private reality.

        Let the subject speak in their own words. Direct quotes carry more weight than paraphrase.
        Show the person in action, not just in description.

        **Closing:** End with a human moment, not a policy point. The last image should be the person
        being themselves — a gesture, a habit, a quiet moment that crystallizes who they are. The best
        profile closings make the reader feel like they just left the room where this person was sitting.

        For the headline: lead with character, not title. "The Woman Who Drives to Sacramento Every
        Month" beats "Meet the New Housing Commissioner."
      TXT
      "context_profile" => {
        "audience" => "General readers, people interested in local leadership and character",
        "distribution" => "garryslist.org, email digest",
        "success_criteria" => "Reader feels they've met a real person. Character illuminated through specific moments.",
        "exemplar_titles" => [
          "The Surgeon Who Became Oakland's Unlikely Housing Advocate",
          "Inside Daniel Lurie's First 100 Days"
        ],
        "anti_patterns" => [
          "Resume recitation",
          "Policy points instead of human moments",
          "Hagiography"
        ]
      }
    },
    "expose_accountability" => {
      "name" => "Exposé / Accountability",
      "position" => 4,
      "description" => "Follow-the-money investigation. Name names, cite $ amounts, demand answers.",
      "context_instructions" => <<~TXT,
        ### Article Engine: EXPOSÉ / ACCOUNTABILITY

        **Audience:** Readers who suspect something is wrong and want someone to prove it with receipts.
        Taxpayers, watchdogs, journalists, government employees who see waste from the inside. They want
        names, dollar amounts, and the specific mechanism of the grift. They share these articles with
        "THIS is what I've been saying" energy.

        **Structure:** Follow the money. Every claim needs a receipt: a budget line, a contract number,
        a Form 700 disclosure, a public records request result. Name names — titles, relationships,
        conflicts of interest. Show the gap between what was promised and what was delivered.

        Build the case like a prosecutor: establish the context, introduce the evidence piece by piece,
        connect the dots. Each section should make the reader angrier. Use dollar amounts as anchors
        — they're the most shareable, most memorable elements.

        **Closing:** End with accountability: who has the power to fix this, what mechanism exists to hold
        them accountable, and what the reader can do about it. The strongest accountability closings
        name the specific next action (file a complaint with X agency, attend Y hearing on Z date).

        For the headline: lead with the dollar amount or the most damning fact.
        "$2.1M to a Nonprofit That Doesn't Exist" beats "Questions About City Spending."
      TXT
      "context_profile" => {
        "audience" => "Taxpayers, watchdogs, investigative-minded readers, government insiders",
        "distribution" => "garryslist.org, X threads (high viral potential), email digest",
        "success_criteria" => "Every claim has a receipt. Reader can verify independently. Named actors, specific amounts.",
        "exemplar_titles" => [
          "SF Paid $2.1M to a Homeless Nonprofit That Can't Account for the Money",
          "The $350K-Per-Unit Housing Math That Nobody Questions"
        ],
        "anti_patterns" => [
          "Vague allegations without evidence",
          "Anonymous sourcing when public records exist",
          "Outrage without receipts"
        ]
      }
    },
    "character_study" => {
      "name" => "Character Study",
      "position" => 5,
      "description" => "One revealing detail unlocks everything. Contrast public persona vs private record.",
      "context_instructions" => <<~TXT,
        ### Article Engine: CHARACTER STUDY

        **Audience:** Readers who want to understand why a public figure does what they do — and whether
        the public image matches reality. Voters evaluating candidates, residents trying to understand
        their elected officials, and anyone who's suspicious of the gap between what politicians say
        and what they do.

        **Structure:** One detail reveals everything. Find the single habit, decision, or pattern that
        unlocks the person's entire approach. Then build outward: contrast the public persona with the
        private record. Use voting records, financial disclosures, and specific decisions as evidence.

        This is NOT a hit piece and NOT a puff piece. It's forensic character analysis. Let the evidence
        speak. The most damning detail is often the most mundane: the meeting they skipped, the vote
        they quietly changed, the donor they keep returning to.

        **Closing:** End with the implication: what does this character pattern mean for the decisions
        ahead? The reader should feel like they can predict what this person will do next — because
        you've shown them the pattern.

        For the headline: lead with the revealing detail or the contrast.
        "The Supervisor Who Votes Yes and Fundraises No" beats "A Look at Supervisor X's Record."
      TXT
      "context_profile" => {
        "audience" => "Voters, politically engaged residents, accountability-minded readers",
        "distribution" => "garryslist.org, X threads, email digest",
        "success_criteria" => "One detail unlocks the whole character. Public persona vs private record contrast is clear.",
        "exemplar_titles" => [
          "The Supervisor Who Votes Yes and Fundraises No",
          "Dean Preston's Voting Record Tells a Different Story Than His Campaign"
        ],
        "anti_patterns" => [
          "Hit piece without evidence",
          "Hagiography",
          "Resume-based analysis instead of pattern-based"
        ]
      }
    },
    "data_demolition" => {
      "name" => "Data Demolition",
      "position" => 6,
      "description" => "Lead with THE number. Use data to dismantle a prevailing narrative.",
      "context_instructions" => <<~TXT,
        ### Article Engine: DATA DEMOLITION

        **Audience:** Data-literate readers who are tired of conventional wisdom and want someone to show
        them what the numbers actually say. They share these articles because THE NUMBER is the hook —
        it's the stat they'll cite at dinner, the one that changes how you see the issue.

        **Structure:** Lead with THE number — the single data point that demolishes the prevailing narrative.
        Make it impossible to unsee. Then build the case: where does the data come from? Who benefits
        from the old narrative? What does the data actually show when you look at it honestly?

        Use comparisons that make scale visceral: "That's $X per resident" or "enough to fund Y for Z years."
        Show your work — link to the dataset, the budget document, the census table. The reader should be
        able to verify every number.

        **Closing:** End with what the data demands: if these numbers are true, what has to change? The
        closing should feel inevitable — the data has already made the argument; you're just naming the
        conclusion the reader has already reached.

        For the headline: THE NUMBER is the headline.
        "$350K Per Unit: The Real Cost of SF Affordable Housing" beats "Analysis of Housing Costs."
      TXT
      "context_profile" => {
        "audience" => "Data-literate readers, policy wonks, skeptics of conventional wisdom",
        "distribution" => "garryslist.org, X threads (number-led tweets go viral), email digest",
        "success_criteria" => "THE number is unforgettable. All data is sourced and verifiable. Narrative demolished.",
        "exemplar_titles" => [
          "$350K Per Unit: The Real Cost of SF Affordable Housing",
          "65% of SF's Homeless Budget Goes to Administration, Not Housing"
        ],
        "anti_patterns" => [
          "Burying the number",
          "Unsourced statistics",
          "Data without narrative demolition"
        ]
      }
    },
    "satire_creative" => {
      "name" => "Satire / Creative",
      "position" => 7,
      "description" => "Humor as weapon. Unconventional structure and creative voice.",
      "context_instructions" => <<~TXT,
        ### Article Engine: SATIRE / CREATIVE

        **Audience:** Readers who are exhausted by earnest policy writing and need someone to say the
        absurd thing out loud. They share these because the humor carries the truth further than a
        straight argument could. The best satire makes you laugh, then makes you angry, then makes
        you think.

        **Structure:** Humor is the weapon, truth is the payload. The comedic frame gives you permission
        to say things that would sound shrill in a policy piece. Commit to the bit — don't break
        character to explain the joke. The absurdity should escalate, with each beat more ridiculous
        than the last, until the real-world parallels become impossible to ignore.

        Specificity makes satire work. Real names, real numbers, real events — exaggerated just enough
        to be funny, close enough to reality to sting. Vague satire ("politicians are bad") is boring.
        Precise satire ("Supervisor X's plan to solve homelessness by renaming it") is devastating.

        **Closing:** The punchline that's also the thesis. The best satirical closings drop the humor
        for one devastating line of sincerity — the moment you show the reader what you were really
        saying all along. Or: escalate the absurdity to its logical conclusion, which turns out to
        be indistinguishable from reality.

        For the headline: commit to the bit from the title.
        "SF Solves Housing Crisis by Redefining 'House'" beats "A Satirical Look at Housing Policy."
      TXT
      "context_profile" => {
        "audience" => "Humor-receptive readers, social media sharers, people exhausted by earnest takes",
        "distribution" => "garryslist.org, X threads (highest viral potential), social media shares",
        "success_criteria" => "Makes reader laugh AND think. Specificity over vague mockery. Truth payload delivered.",
        "exemplar_titles" => [
          "SF Solves Housing Crisis by Redefining 'House'",
          "A Modest Proposal for the Tenderloin"
        ],
        "anti_patterns" => [
          "Vague mockery",
          "Breaking character to explain",
          "Punching down",
          "Mean without substance"
        ]
      }
    }
  }.freeze

  def up
    # ── Step 1: Rename tech_showcase → tech_vision ──────────────────────────
    tech = WritingContext.find_by(slug: "tech_showcase")
    if tech
      tech.update!(slug: "tech_vision", name: "Tech Vision")
      Rails.logger.info "[ExpandContextTaxonomy] Renamed tech_showcase → tech_vision"
    end

    # ── Step 2: Backfill Post outline JSONB (single SQL UPDATE) ───────────
    execute <<~SQL
      UPDATE posts SET outline = jsonb_set(outline, '{article_type}', '"tech_vision"')
      WHERE outline IS NOT NULL AND outline->>'article_type' = 'tech_showcase'
    SQL
    Rails.logger.info "[ExpandContextTaxonomy] Backfilled Post outlines: tech_showcase → tech_vision"

    # ── Step 3: Seed/update all 8 contexts (inlined) ─────────────────────
    editorial_stance = AppConstants.editorial_stance

    CONTEXTS.each do |slug, attrs|
      instructions = attrs["context_instructions"].strip
      instructions = instructions.gsub("{{editorial_stance}}", editorial_stance)

      ctx = WritingContext.find_or_initialize_by(slug: slug, is_global: true)
      ctx.assign_attributes(
        name: attrs["name"],
        position: attrs["position"],
        description: attrs["description"],
        context_instructions: instructions,
        context_profile: attrs["context_profile"]&.deep_symbolize_keys
      )
      ctx.save!
      Rails.logger.info "[ExpandContextTaxonomy] Seeded/updated context: #{slug} (#{ctx.previously_new_record? ? 'created' : 'updated'})"
    end
  end

  def down
    # Reverse the rename
    tech = WritingContext.find_by(slug: "tech_vision")
    tech&.update!(slug: "tech_showcase", name: "Tech Showcase")

    # Reverse Post JSONB backfill
    execute <<~SQL
      UPDATE posts SET outline = jsonb_set(outline, '{article_type}', '"tech_showcase"')
      WHERE outline IS NOT NULL AND outline->>'article_type' = 'tech_vision'
    SQL

    # Remove the 4 new contexts (keep original 4)
    %w[expose_accountability character_study data_demolition satire_creative].each do |slug|
      WritingContext.find_by(slug: slug, is_global: true)&.destroy
    end
  end
end
