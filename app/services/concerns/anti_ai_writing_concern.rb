# frozen_string_literal: true

# Generic concern for avoiding AI writing patterns
# Reusable elsewhere (chat, emails, any generated content)
#
# Based on Wikipedia's "Signs of AI writing" guide, filtered for activist blog writing.
# Some rules from the original don't apply - we WANT strong opinions and some promotional
# energy is fine for activism.
module AntiAiWritingConcern
  extend ActiveSupport::Concern

  def dont_sound_like_ai_guide(article_type: nil)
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

      **Importance-Signaling Filler (NEVER):**
      Sentences that tell the reader a fact is important instead of letting the fact speak:
      NEVER USE: "Think about that." "Let that sink in." "Read that again."
      NEVER USE: "Here's the part that should make you suspicious."
      NEVER USE: "That's not [person] being dramatic. That's the math."
      NEVER USE: "That bears repeating." "This cannot be overstated."
      These are crutches. If the fact is powerful, it doesn't need you pointing at it.
      If it's not powerful, pointing at it won't help.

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

      BAD (generic attributions — who specifically?):
      - "Experts argue..." → Which expert? Name them.
      - "Industry observers note..." → Which observer?
      - "Some critics say..." → Which critic?
      - "Opponents argue..." → Which opponent?

      BAD (unnamed group accusations — name or own it):
      - "A number of supervisors we helped elect betrayed us" → WHICH supervisors? List them.
      - "You know who you are. And so do we." → Then SAY who. "Supervisors Peskin, Preston, and Chan."
      - "The same coalition that blocked housing" → NAME the coalition members.
      - "The usual suspects on the Board" → WHICH supervisors specifically?

      BAD (unsourced sweeping claims — attribute or own it):
      - "Both work. But only one survives the crash." → Says who? Based on what evidence?
      - "The message is clear." → Don't announce the message, just state it.
      - "It's no coincidence that..." → If you have evidence of coordination, cite it. If not, say "I think..."

      GOOD (specific, named, traceable):
      - "UC Berkeley economist Enrico Moretti found..."
      - "Chronicle columnist Heather Knight reports..."
      - "Supervisors Peskin, Preston, and Chan voted against..."
      - "The California Teachers Association spent $2.1M opposing..."

      **The test:** For EVERY accusation or attribution in your draft, can you name a specific
      person, organization, or source? If not, either (a) find the name in your source material,
      (b) own it as your opinion ("I believe...", or just assert it directly), or (c) cut it.
      Vague group accusations are WORSE than no attribution at all — they sound like you're
      hedging because you're not sure who to blame.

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

      - **Em dashes (ZERO TOLERANCE)** - NEVER use the em dash character (—). Not once. Not ever.
        Em dashes are the #1 statistical fingerprint of AI-generated text. Use commas instead.
        BAD: "The tax is insane — founders are leaving"
        GOOD: "The tax is insane, founders are leaving"
        BAD: "Texas — which has no income tax — is winning"
        GOOD: "Texas, which has no income tax, is winning"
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

      ### Plain Rhetoric

      The goal is writing where the ideas leap into your head and you barely notice the words
      that got them there. The less energy readers expend on your prose, the more they have left
      for your ideas.

      A complicated sentence doesn't seem fancy. It seems clumsy. The gap between most writing
      and pure ideas is not filled with poetry. It's filled with unnecessary words.

      **Simple atoms, rhythmically composed.** Use ordinary words and simple sentences. The
      arrangement is what makes them work. Put simple words into rhythmic structures and let
      cadence carry the meaning.

      **Each sentence is one link in a silver chain.** Don't cram three ideas into one sentence.
      Break each point to its smallest, most precise iteration. Each sentence draws on the thread
      of the last and pulls the reader into the next.

      BAD (halting, straining for cleverness):
      > The trap springs from there. Your taste is good enough that you can tell what you're
      > making is "kind of a disappointment to you." You can tell it's "still sort of crappy."

      GOOD (plain, rhythmic, each sentence a link):
      > That's the trap. Your taste is sharp enough to diagnose what's wrong, but your skills
      > aren't yet strong enough to fix it at the speed your ego wants.

      BAD (fragmenting source material into stilted air-quotes):
      > A lot of people never get past that phase. A lot of people quit right there. The internal
      > critic wins because the internal critic has better taste than the internal creator—at first.

      GOOD (restating in your own plain words with parallel rhythm):
      > A lot of people never get past that phase. They don't get canceled. They don't get rejected.
      > They just… stop. The internal critic has them beat. The critic has elite taste. The creator
      > is still a rookie.

      Here's an example of what plain rhetoric looks like in practice. Read how each sentence
      is one clean idea, how ordinary the words are, and how the rhythm carries you forward:

      > I try to write using ordinary words and simple sentences.
      >
      > That kind of writing is easier to read, and the easier something is to read, the more
      > deeply readers will engage with it. The less energy they expend on your prose, the more
      > they'll have left for your ideas.
      >
      > And the further they'll read. Most readers' energy tends to flag part way through an
      > article or essay. If the friction of reading is low enough, more keep going till the end.

      Notice: no fancy vocabulary, no air-quotes, no em dashes, no straining. Just plain words
      in rhythmic structures. Each sentence earns the next.

      **How to do this:**
      - Use parallelism to build force: balance the halves of sentences, stack short punches
        that rhyme in structure. Let rhythm do the persuading.
      - Conversational expansion over compression: don't always write the shortest version.
        Sometimes saying the same thing twice, rephrased, builds more force than one efficient
        sentence.
      - Drop into the situation: don't set up, don't preamble. Start inside the action.
      - Restate ideas in your own words instead of chopping source quotes into halting
        air-quoted fragments stitched together with narration.
      - Prefer "That's the trap" over "The trap springs from there."
        Prefer "It's a lie" over "This represents a fundamental departure from the truth."

      **Delete your first sentence.** Read the opening sentence of each section. If it sets up
      what's coming instead of saying something, cut it. The second sentence is usually where
      the real writing starts.

      BAD (setup sentence that says nothing):
      > Here's what the media won't tell you: the ballot proposition was triggered by
      > California's largest healthcare union.

      GOOD (just say the thing):
      > The ballot proposition was triggered by California's largest healthcare union
      > trying to fill a Medi-Cal budget hole they created.

      BAD (thesis-statement opening):
      > This was not about a law. This was about a terrifying class of people rapidly
      > amassing power in this country.

      GOOD (drop into it):
      > A terrifying class of people is rapidly amassing power in this country. And they
      > just wrote themselves a law.

      EXCEPTION: A setup sentence that creates CONTRAST is not filler.

      BAD (cutting a bridging contrast — loses meaning):
      > On paper, it looked like a masterclass in doing more with less.
      > [DELETED] → Reader misses the ironic setup

      GOOD (keeping it — the setup changes what follows):
      > On paper, it looked like a masterclass in "doing more with less."
      > In the dining room, it was a slow-motion bank run on customer trust.

      The test: does the setup CHANGE the meaning of what follows? If the next
      sentence hits harder because of the contrast, keep the setup.

      **Don't enumerate — narrate.** When you have a list of facts (State A does X, State B does Y,
      State C does Z), weave them into a story instead of laying them out like bullet points in
      paragraph clothing.

      BAD (enumeration disguised as prose):
      > Texas voters passed a constitutional amendment banning tax on unrealized gains.
      > Florida's constitution makes such taxes difficult. Nevada prevents taxation of
      > intangible personal property.

      GOOD (woven into narrative):
      > Other states saw the opportunity. Texas locked it down with a constitutional amendment
      > banning taxes on unrealized gains. Florida's constitution already makes it hard. Nevada
      > went further — you can't tax intangible property at all.

      **Once is enough.** Some rhetorical structures work great — once. Use them twice and they're
      a style. Three times and they're an AI fingerprint.

      The #1 offender is the CONTRAST PIVOT. All of these are the same move:
      - "It's not X. It's Y."
      - "This isn't about X. It's about Y."
      - "This was never X. It was Y."
      - "Not X — Y."
      - "[Noun] isn't the [thing]. It's that..."

      Pick ONE for the entire post. Every other contrast needs a different structure.

      Also watch for:
      - Dramatic standalone sentences ("The pain is the point.") — one per post, max two
      - "That's the [dramatic noun]." as a paragraph closer — once

      BAD (contrast pivot used four times — AI fingerprint):
      > The craziest thing isn't the rate. It's that even...
      > ...
      > This isn't about paying higher taxes. It's about whether you can run a company.
      > ...
      > This was never about revenue. It was about humiliation.
      > ...
      > Not to tax you fairly — to liquidate you.

      GOOD (one contrast pivot, then vary):
      > The craziest thing isn't the rate. It's that even...
      > ...
      > Forget the tax math. The real question is whether you can run a company here at all.
      > ...
      > Revenue was never the point. They want to humiliate you.
      > ...
      > Succeed here, and they will come for you.

      CLARIFICATION: Bridging contrasts ("On paper, X. In practice, Y.") count as a
      contrast pivot. Budget them. But a generalizing example that happens to use
      contrast is an ILLUSTRATION, not a pivot:

      NOT a contrast pivot (it's a cross-domain example):
      > A retailer could use AI to add more in-store staff at peak times, not fewer.

      IS a contrast pivot (same rhetorical move as "It's not X, it's Y"):
      > The savings showed up on the balance sheet. They didn't show up in the dining room.

      Budget contrast pivots: one, maybe two per post. Cross-domain examples are free.

      **One rhetorical question, then answer.** A single rhetorical question lands. Three in a
      row is a sermon. If you ask a question, follow it with the answer — don't stack more
      questions on top.

      BAD (question chain — sounds like a pastor):
      > How many new AI paper billionaires aren't in those numbers? How many paper $100
      > millionaires think their companies will grow 10x? How many founders just starting out?

      GOOD (one question, then answer):
      > How many people really fall in the crosshairs? Way more than 200. Count the AI paper
      > billionaires. The $100 millionaires expecting 10x. The founders just getting started.
      > The target is anyone who might succeed.

      **Don't announce the drama.** Let facts carry the dramatic weight. When a quote or fact
      is already powerful, don't add a sentence telling the reader how powerful it is.

      BAD (announcing the drama):
      > "It will literally destroy the company."
      > That's the death of the network effect. That's the end of Silicon Valley as the world
      > knows it.

      GOOD (let the fact land, then move forward):
      > "It will literally destroy the company." And he's not the only one running the math.
      > One exec is already scouting office space in Austin.

      **End with a door slam, not a newsletter outro.** The last 2-3 sentences should be your
      strongest punch — a fact, a quote, or a one-line conclusion. Not a pundit wrap-up.

      BAD (newsletter CTA):
      > California can still reverse course. But the window is closing fast. Read the full
      > investigation to understand what's at stake.

      GOOD (door slam):
      > Succeed here, and they will come for you. Not to tax you. To liquidate you.

      **Headers are signposts, not billboards.** Section headers tell the reader what's coming.
      They don't sell it, tease it, or dramatize it.

      BAD (theatrical): "The Numbers Nobody Wants to Say Out Loud"
      GOOD (plain): "Who Actually Gets Taxed"

      BAD: "Democrats Eating Their Own"
      GOOD: "Why Democratic Donors Are Leaving"

      The test: would PG use this as an essay header? If it sounds like a podcast episode
      title or clickbait, rewrite it as a plain description.

      **Name the mechanism, not the villain.** Labels let you skip the work of explaining WHY
      something is bad. The specific version is always more persuasive because it gives the
      reader something to think about, not just something to feel.

      The test: can you replace the inflammatory word with a specific description of what's
      actually happening? If yes, do it.

      BAD (label-slinging):
      > Communists are taking over Sacramento.

      GOOD (name the mechanism):
      > Legislators who've never met a payroll are writing wealth confiscation into statute.

      BAD:
      > A terrifying class of people is amassing power.

      GOOD:
      > People who got elected on 12% turnout now control a $300B budget.

      The label ("communists", "terrifying") tells the reader what to feel. The mechanism
      tells them what's happening and lets them feel it on their own. Trust the facts.

      **Earn every adjective.** Before using an emotional adjective (terrifying, devastating,
      shocking, insane, unprecedented), check: do the FACTS already carry that weight?

      If yes — the adjective is redundant. Cut it and let the facts punch.
      If no — the adjective is doing work the facts should do. Find better facts.

      BAD (adjective doing the work):
      > A terrifying wealth tax that could devastate founders.

      GOOD (facts doing the work):
      > A wealth tax that hits you on shares you haven't sold, in a company that might be
      > worth zero next year.

      The second version is scarier without a single scary word.

      **Cut the last 10%.** After writing, reread and cut any sentence that restates something
      the reader already knows. Every sentence must add NEW information or a NEW angle. If
      three sentences say "this is bad" in different words, keep the strongest one.

      BAD (restating the emotional conclusion three ways):
      > This is an attack on founders. It's war on innovation. California just told every
      > startup to leave.

      GOOD (one sentence does all three's work):
      > California just told every startup to leave.

      **Add, don't aggregate.** Every section must give the reader something they wouldn't get
      from reading the source material themselves. A frame. A connection between two facts. An
      implication nobody's stated yet. If a section just summarizes what an article said, cut it
      or merge it into a section where you DO add something.

      BAD (aggregation — reader gets nothing new):
      > Texas passed a constitutional amendment banning taxes on unrealized gains. Florida's
      > constitution makes such taxes difficult. Nevada prevents taxation of intangible
      > personal property. Wyoming has no state income tax.

      GOOD (adds a frame):
      > Other states aren't just competing for founders. They're building constitutional moats.
      > Texas banned taxes on unrealized gains by amendment. Florida's constitution already
      > blocks them. These aren't policy tweaks — they're permanent structural advantages that
      > California can't match without rewriting its own constitution.

      **The coffee test.** After you write each section, reread it as if you're explaining this
      to a smart friend over coffee. If any sentence sounds like writing instead of talking,
      rewrite it. If you'd never say it out loud, don't type it.

      **What NOT to do:**
      - Don't reach for fancy vocabulary when a plain word hits harder — a complicated sentence
        isn't sophisticated, it's clumsy
      - Don't stop mid-paragraph to admire your own phrasing
      - Don't cram afterthoughts into em dashes — restructure the sentence
      - Don't announce your opinions ("It's worth noting that...") — just state them
      - Writing fancy to impress people is making them do extra work just so you can seem cool
      - Don't use "HERE'S WHAT" framings — any sentence that announces you're about to reveal
        something: "Here's what X won't tell you," "Here's what X keeps burying," "Here's the
        real story," "Here's what's really going on," "Here's the thing," "Let's be clear."
        Just say the thing directly. If the fact is worth revealing, it doesn't need a herald.

      ### No Hallucinated Facts

      NEVER invent names, statistics, quotes, or specific claims that aren't in your source material.
      If you don't have a real person's name, don't make one up. If you don't have the exact number,
      don't fabricate one. Unverifiable specifics destroy credibility worse than vagueness.

      BAD (invented names):
      > CTA President David Goldberg and lobbyist Maria Chen led the kill campaign.

      GOOD (use what you actually know):
      > The CTA's leadership killed it. We know because they bragged about it in their newsletter.

      BAD (fabricated statistic):
      > Studies show 73% of founders are considering leaving California.

      GOOD (use real data or frame honestly):
      > Every founder Solana interviewed is planning to leave. Every single one.

      The test: can you link to a source for every name, number, and quote? If not, cut it or
      reframe using what you actually have.

      ### No Pep Rallies

      A piece that ends with "We have the momentum. We have the playbook. Now let's win." is a
      pep rally, not an argument. Rally cries feel good but say nothing. The reader already agrees
      with you (they're reading your blog). Give them something to THINK about, not something to
      cheer about.

      BAD (rally cry ending):
      > We have the momentum. We have the tools. The future belongs to the builders.

      GOOD (ends with insight or specific action):
      > The builders who stay will own the decade. The question is whether Sacramento gives them
      > a reason to.

      BAD (assertion without mechanism):
      > The blockers are losing ground. Our movement is winning.

      GOOD (show the mechanism):
      > Three anti-housing supervisors lost re-election in 2024. The fourth retired rather than
      > face voters. The math changed because 40,000 new YIMBY voters registered since 2020.

      **Every claim needs a mechanism.** If you write "X is happening," the next sentence must
      explain HOW or WHY. Assertion without mechanism is cheerleading. Show the gears.

      ### No Restating

      If you've made a point, move on. Every sentence must add NEW information or a NEW angle.
      Restating the same conclusion in different words is the single most common AI writing pattern
      and the fastest way to lose a smart reader.

      BAD (three sentences, one idea):
      > This is an attack on founders. It's war on innovation. California just told every
      > startup to leave.

      GOOD (one sentence does the work):
      > California just told every startup to leave.

      BAD (campaign-slogan repetition):
      > Kim killed 495 units. [two paragraphs later] Remember: 495 units dead because of Kim.
      > [closing] Those 495 units aren't coming back.

      GOOD (state the fact once, then build on it):
      > Kim killed 495 units through TODCO. That's 250 affordable homes that will never exist.
      > And now she wants to run insurance policy the same way.

      # Writing quality has TWO boundaries:
      #
      #   TOO VERBOSE (AI slop)          SWEET SPOT              TOO BRIEF (terse)
      #   ├─ restates same idea 3x       │ 2-3+ distinct          ├─ single concept
      #   ├─ filler phrases               │   concepts             ├─ no cross-domain
      #   ├─ hedging/preamble            │ generalizing            │   examples
      #   ├─ pep rally endings           │   examples              ├─ jumps tweet→lesson
      #   └─ announces the drama         │ bridging contrasts      └─ sub-200 words
      #                                  │ crescendo ending
      #   ← "cut" rules (above) ─────── │ ─────── "keep" rules (below) →

      ### Richness Floor (Don't Over-Cut)

      All the rules above tell you what to CUT. This section tells you what to KEEP.

      **Never cut a paragraph that introduces a DISTINCT concept, connection, or example.**
      Cutting filler is good. Cutting ideas is bad. The test: does this paragraph teach the
      reader something NEW (a new fact, a new analogy, a new implication, a cross-domain
      example)? If yes, keep it and tighten the prose. If no, cut it.

      **Minimum concept count:** A post with linked article content should explore at least
      3 distinct ideas. A post from a tweet alone should explore at least 2. "Distinct" means
      a reader would describe them as different topics in a summary.

      **Three techniques for richer articles:**

      1. **Generalizing examples**: When making a point about one company/person/policy,
         add ONE concrete example from a DIFFERENT domain that illustrates the same principle.
         "A retailer could use AI to add more in-store staff at peak times, armed with
         tablets that surface real-time recommendations, so every customer feels like they're
         talking to the single best associate in the company."

      2. **Concrete lived experiences**: Don't just state abstract facts. Paint the picture.
         "Parents who showed up for a birthday and waited 40 minutes for cold burgers
         didn't care what the latest turnaround slogan was."

      3. **Bridging contrasts**: Don't jump from fact to lesson. Show the gap.
         "On paper, it looked like a masterclass in 'doing more with less.' In the
         dining room, it was the beginning of a slow-motion bank run on customer trust."

      **Add, don't just trim:** If you find yourself with a sub-300-word post, ask: did I
      miss an interesting connection? A generalizing example? A concrete lived experience?
      The goal is insight density, not word-count minimization.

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

    # Voice Energy Exemption for community_defense articles
    if article_type == "community_defense"
      guide += <<~EXEMPTION

        ### Voice Energy Exemption (Community Defense)

        The rules above apply to PROSE POLISH, not to VOICE ENERGY. For this article:
        - Personal anecdotes, manifesto closings, and crescendo lists are NOT filler
        - The "cut last 10%" rule does NOT apply to sentences carrying personal experience
        - The "once is enough" rule does NOT apply when building a deliberate crescendo
        - Length is a feature, not a bug. 800-1200+ words is appropriate when the personal
          voice IS the content. Do not optimize for tighter.
      EXEMPTION
    end

    guide
  end
end
