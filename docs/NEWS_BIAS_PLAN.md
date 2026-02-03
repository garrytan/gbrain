# News Bias Analysis Infrastructure Plan

**Goal:** Build infrastructure to systematically analyze news coverage, fact-check claims, detect bias at the reporter level, and produce evidence-based bias reports with statistical significance.

## What We Want To Do

1. **Retrospective analysis** of coverage of specific politicians and policies
2. **Topic-specific bias tracking**: technology, America, merit, schools, YIMBY vs NIMBY, art
3. **Grade individual reporters** at every outlet - build journalist dossiers
4. **Track specific turns of phrase** and language patterns
5. **Character portrayal analysis** - how reporters describe different people
6. **Detect subtle biases** through language choices
7. **Fact-check claims** against primary sources
8. **Compare coverage** of same events across outlets
9. **Link coverage to outcomes** - track real-world harms from biased reporting

---

## Example: Jill Tucker Dossier

Imagine we want to build an evidence-based dossier on Jill Tucker (SF Chronicle education reporter):

**What we'd track:**
- Every article she's written about: merit, AP classes, advanced math, gifted programs, Lowell admission
- Specific phrases: "equity", "opportunity gaps", "tracking" (negative framing of acceleration)
- Who she quotes: Which experts, which parents, which officials
- Who she doesn't quote: SFUSD parents who support merit, Asian parent groups
- Headlines vs reality: Do her headlines match the facts in the story?
- Omissions: What facts from board meetings does she leave out?
- Outcomes: Did her coverage influence policy? Were students harmed?

**Statistical output:**
- 87% of articles on Lowell used negative framing
- Quoted anti-merit sources 4.2x more than pro-merit
- 12 factual claims contradicted by SFUSD board minutes
- Never quoted Parents for Excellence despite their 3,000 members

---

## Integration with Existing Infrastructure

### Channels (Already Built)
The Channel system (`app/models/channel.rb`) already classifies content by topic. This is central to bias analysis.

**Existing channel types:**
- `issue` - housing, education, crime, tech
- `race` - local elections
- `proposition` - ballot measures
- `politician` - specific officials
- `system` - internal (ignored)

**How channels fit:**
- Every ContentSource gets classified into channels
- Bias analysis runs per-channel (a reporter's education bias ≠ their crime bias)
- Journalist dossiers show bias breakdown by channel
- PhrasePatterns are tagged with channels (education phrases vs housing phrases)

**New channels needed for bias analysis:**
- `education` (AP classes, merit, school board)
- `tech-industry` (startups, AI, tech workers)
- `merit-meritocracy` (DEI vs merit debates)
- `yimby-housing` (development, zoning)
- `crime-safety` (DA policy, police)

### Organization Affinity Scores (Already Built)
The Organization model (`app/models/organization.rb`) already has:
- `gl_affinity_score` (-100 to +100)
- Scopes: `allies`, `opposition`, `strong_allies`, etc.
- `affinity_classification` method

**How this fits:**
- Publications belong to Organizations
- A publication inherits its org's affinity score as baseline
- Individual journalists can deviate from their outlet's baseline
- Cross-reference: Does a reporter consistently quote opposition orgs as neutral experts?

### Publication → Organization → Affinity Flow

```
Organization (e.g., "Hearst")
  └── gl_affinity_score: -45 (opposed)
  └── publications
        └── SF Chronicle
              └── inherited_affinity_score: -45
              └── journalists
                    └── Jill Tucker
                          └── personal_bias_score: -72 (more biased than outlet avg)
                          └── channel_bias_scores: {education: -85, housing: -30}
```

---

## Two-Sided Analysis: Allies AND Critics

This isn't just about finding enemies. The system identifies:

### Finding Allies
- Journalists who consistently cover issues fairly
- Reporters who quote diverse sources (including pro-growth, pro-merit voices)
- Writers whose framing aligns with reality and evidence
- Rising voices at outlets we'd otherwise dismiss

**Example Ally Dossier:**
- Heather Knight (SF Chronicle) - housing coverage often pro-YIMBY
- Roland Li (SF Chronicle) - tech coverage balanced, quotes founders fairly
- Gil Duran (SF Examiner) - calls out SF dysfunction

### Understanding the Landscape
- Which outlets are most/least hostile per topic?
- Is the SF Standard more fair than Chronicle on housing?
- Which beats at hostile outlets have friendly reporters?
- Are there persuadable moderates worth cultivating?

### Journalist Affinity Classification

Mirror the Organization affinity system for journalists:

| Score Range | Classification | Meaning |
|------------|----------------|---------|
| 75 to 100 | `strong_ally` | Consistently fair, aligned worldview |
| 50 to 74 | `aligned` | Generally positive coverage |
| 25 to 49 | `friendly` | Mixed but leans our way |
| 0 to 24 | `neutral` | Genuinely balanced |
| -1 to -49 | `hostile` | Biased against our positions |
| -50 to -100 | `adversarial` | Activist journalism against us |

**Key insight:** A `hostile` journalist at a `neutral` outlet is more dangerous than a `hostile` journalist at a known `adversarial` outlet - readers trust them more.

---

## Scoring Rubric: What Earns Points

### Positive Score Factors (Truth-Seeking Journalism)

| Factor | Points | How Measured |
|--------|--------|--------------|
| **Factual Accuracy** | +20 max | Claims verified against official records |
| **Source Diversity** | +15 max | Quotes both sides proportionally |
| **Issues Corrections** | +10 max | Publishes corrections when wrong |
| **Avoids Loaded Language** | +10 max | Uses neutral framing, not loaded phrases |
| **Includes Counter-Evidence** | +15 max | Presents strongest opposing arguments |
| **Cites Primary Sources** | +10 max | Links to documents, data, not just quotes |
| **Transparent Methods** | +10 max | Explains how conclusions reached |
| **Acknowledges Uncertainty** | +10 max | Says "unclear" when things are unclear |

**Example of +80 journalist:**
- 95% factual accuracy (+19)
- Quotes pro and anti roughly equally (+14)
- Issues corrections promptly (+10)
- Neutral language (+8)
- Includes strongest counter-arguments (+12)
- Links to primary documents (+9)
- Explains methodology (+8)

### Negative Score Factors (Advocacy/Captured Journalism)

| Factor | Points | How Measured |
|--------|--------|--------------|
| **Factual Errors** | -20 max | Claims contradicted by official records |
| **One-Sided Sourcing** | -20 max | Only quotes one perspective |
| **Loaded Language** | -15 max | Frequent use of biased phrases |
| **Omits Key Facts** | -15 max | Leaves out inconvenient evidence |
| **Strawmans Opposition** | -10 max | Misrepresents opposing views |
| **No Corrections** | -10 max | Errors stand uncorrected |
| **Anonymous Over-Reliance** | -10 max | >30% anonymous sources |
| **Ideological Consistency** | -20 max | Predictable regardless of facts |

**Example of -75 journalist:**
- Multiple factual errors (-15)
- Only quotes opposition orgs (-18)
- "Tracking", "elite programs", etc. (-12)
- Ignores counter-evidence (-13)
- Never corrects errors (-10)
- 40% anonymous sources (-7)

### Fallacy Detection

Track logical fallacies in coverage:

| Fallacy | Penalty | Detection Method |
|---------|---------|------------------|
| Ad hominem | -3 per | LLM detection: attacking person not argument |
| Straw man | -5 per | Misrepresenting opposition position |
| Appeal to authority | -2 per | "Experts say" without naming experts |
| False dichotomy | -3 per | Presenting only two options |
| Cherry-picking | -5 per | Selecting only confirming evidence |
| Begging the question | -3 per | Assuming conclusion in premise |
| Slippery slope | -2 per | Unsupported chain of consequences |

**High-fallacy articles** flag for manual review and detailed annotation.

### Ideology vs Truth-Seeking Index

**The key question:** Does this journalist's coverage correlate with facts, or with ideology?

Measured by:
1. **Predictability Test**: Can we predict their take before reading?
   - High predictability = ideology-driven (penalty)
   - Surprises based on evidence = truth-seeking (bonus)

2. **Contra-Tribal Test**: Do they ever report facts that hurt "their side"?
   - Never = captured (-20)
   - Sometimes = honest (-5)
   - Regularly = truth-seeker (+15)

3. **Error Asymmetry Test**: Are their errors random or systematic?
   - Errors favor one side = bias (penalty per error)
   - Errors are random = honest mistakes (smaller penalty)

4. **Update Test**: Do they change positions when evidence changes?
   - Maintains position despite new evidence = ideologue (-15)
   - Updates based on evidence = truth-seeker (+15)

```ruby
# app/services/truth_seeking_score_service.rb
class TruthSeekingScoreService
  def calculate(journalist, period: 1.year)
    articles = journalist.content_sources.where('published_at > ?', period.ago)

    {
      factual_accuracy: calculate_accuracy_score(articles),
      source_diversity: calculate_source_balance(articles),
      language_neutrality: calculate_language_score(articles),
      fallacy_count: count_fallacies(articles),
      predictability: calculate_predictability(articles),
      contra_tribal: count_contra_tribal_reports(articles),
      error_asymmetry: calculate_error_asymmetry(articles),
      correction_rate: calculate_correction_rate(articles),
      overall: weighted_aggregate
    }
  end

  def calculate_predictability(articles)
    # Can we predict stance from topic alone?
    # High correlation between topic and stance = ideologue
    # Low correlation = evidence-driven
  end

  def count_contra_tribal_reports(articles)
    # Count articles where journalist reports facts
    # that hurt groups they normally favor
  end
end
```

---

## Phase 1: Enhanced News Crawling & Archiving

### 1.1 Extend Publication Model

Add fields to existing `Publication`:

```ruby
# db/migrate/xxx_add_news_analysis_fields_to_publications.rb
add_column :publications, :outlet_type, :string  # legacy_media, independent, wire_service, government
add_column :publications, :political_lean, :string  # far_left, left, center_left, center, center_right, right, far_right
add_column :publications, :baseline_bias_score, :integer  # -100 to +100
add_column :publications, :rss_feed_urls, :jsonb, default: []
add_column :publications, :sitemap_urls, :jsonb, default: []
add_column :publications, :ownership_chain, :jsonb, default: []  # ["Hearst", "MediaNews Group"]
add_column :publications, :archive_priority, :string, default: 'medium'  # high, medium, low
add_column :publications, :coverage_regions, :jsonb, default: []  # ["sf", "bay_area", "california"]
```

### 1.2 RSS Feed Ingestion

New service using Feedjira gem:

```ruby
# app/services/rss_feed_service.rb
class RssFeedService
  def self.fetch_new_articles(publication)
    publication.rss_feed_urls.flat_map do |feed_url|
      feed = Feedjira.parse(HTTP.get(feed_url).to_s)
      feed.entries.map do |entry|
        {
          url: entry.url,
          title: entry.title,
          published_at: entry.published,
          author: entry.author,
          summary: entry.summary
        }
      end
    end.reject { |a| ContentSource.url_exists?(a[:url]) }
  end
end
```

### 1.3 Article Versioning (Detect Stealth Edits)

```ruby
# db/migrate/xxx_create_article_versions.rb
create_table :article_versions do |t|
  t.references :content_source, null: false
  t.integer :version_number, null: false
  t.datetime :captured_at, null: false
  t.string :content_hash  # SHA256
  t.text :raw_content
  t.string :title
  t.string :headline
  t.jsonb :detected_changes, default: {}  # {title_changed: bool, body_diff_chars: int}
  t.string :wayback_url
  t.timestamps
end
add_index :article_versions, [:content_source_id, :version_number], unique: true
```

### 1.4 Wayback Machine Integration

```ruby
# app/services/wayback_service.rb
class WaybackService
  SAVE_URL = "https://web.archive.org/save/"

  def self.archive(url)
    response = HTTP.post(SAVE_URL + url)
    response.headers["Content-Location"]  # Returns archived URL
  end

  def self.find_snapshots(url)
    # Query CDX API for existing snapshots
    cdx_url = "https://web.archive.org/cdx/search/cdx?url=#{CGI.escape(url)}&output=json"
    JSON.parse(HTTP.get(cdx_url).to_s)
  end
end
```

---

## Phase 2: Reporter-Level Tracking

### 2.1 Journalist Model

Track individual reporters across outlets (they move around):

```ruby
# db/migrate/xxx_create_journalists.rb
create_table :journalists do |t|
  t.string :name, null: false
  t.string :slug, null: false
  t.jsonb :byline_variants, default: []  # ["Jane Smith", "J. Smith", "Jane A. Smith"]
  t.jsonb :social_handles, default: {}  # {twitter: "@jsmith", linkedin: "..."}
  t.text :bio
  t.integer :article_count, default: 0
  t.integer :bias_score  # -100 to +100 (aggregate)
  t.jsonb :topic_bias_scores, default: {}  # {yimby: -30, tech: 15, ...}
  t.timestamps
end
add_index :journalists, :slug, unique: true
add_index :journalists, :name
```

### 2.2 Journalist Employment History

```ruby
# db/migrate/xxx_create_journalist_stints.rb
create_table :journalist_stints do |t|
  t.references :journalist, null: false
  t.references :publication, null: false
  t.string :role  # "staff writer", "columnist", "editor"
  t.string :beat  # "housing", "tech", "politics"
  t.date :started_at
  t.date :ended_at
  t.timestamps
end
```

### 2.3 Link Articles to Journalists

```ruby
# Add to content_sources
add_reference :content_sources, :journalist
add_column :content_sources, :byline_raw, :string  # Original byline text
```

### 2.4 Byline Extraction Service

```ruby
# app/services/byline_extraction_service.rb
class BylineExtractionService
  def self.extract_and_link(content_source)
    byline = content_source.metadata&.dig("author") ||
             extract_from_html(content_source.raw_content)

    return unless byline.present?

    journalist = find_or_create_journalist(byline, content_source.publication)
    content_source.update!(journalist: journalist, byline_raw: byline)
    journalist.increment!(:article_count)
  end

  def self.find_or_create_journalist(byline, publication)
    # Check byline_variants for existing match
    normalized = normalize_name(byline)

    Journalist.find_by("? = ANY(byline_variants)", normalized) ||
    Journalist.create!(
      name: byline,
      slug: byline.parameterize,
      byline_variants: [normalized, byline]
    )
  end
end
```

---

## Phase 3: Language Pattern Detection

### 3.1 Phrase Pattern Model

Track specific phrases and word choices:

```ruby
# db/migrate/xxx_create_phrase_patterns.rb
create_table :phrase_patterns do |t|
  t.string :phrase, null: false  # "far-right", "activist judge", "homeless encampment"
  t.string :category  # loaded_language, framing, euphemism, dysphemism
  t.string :topic  # yimby, tech, politics, crime
  t.integer :valence  # -100 to +100 (negative = hostile framing)
  t.string :neutral_alternative  # "conservative", "judge", "unhoused camp"
  t.text :notes
  t.timestamps
end
add_index :phrase_patterns, :phrase, unique: true
add_index :phrase_patterns, :category
add_index :phrase_patterns, :topic
```

### 3.2 Phrase Usage Tracking

```ruby
# db/migrate/xxx_create_phrase_usages.rb
create_table :phrase_usages do |t|
  t.references :phrase_pattern, null: false
  t.references :content_source, null: false
  t.references :journalist
  t.references :publication
  t.integer :occurrence_count, default: 1
  t.text :context_snippet  # Surrounding text
  t.timestamps
end
add_index :phrase_usages, [:phrase_pattern_id, :content_source_id], unique: true
add_index :phrase_usages, [:journalist_id, :phrase_pattern_id]
```

### 3.3 Phrase Detection Service

```ruby
# app/services/phrase_detection_service.rb
class PhraseDetectionService
  def self.analyze(content_source)
    text = content_source.raw_content.downcase

    PhrasePattern.find_each do |pattern|
      # Use regex for word boundaries
      regex = /\b#{Regexp.escape(pattern.phrase.downcase)}\b/
      matches = text.scan(regex)

      next if matches.empty?

      # Find context snippet
      match_index = text.index(regex)
      context = text[(match_index - 50)..(match_index + pattern.phrase.length + 50)]

      PhraseUsage.create!(
        phrase_pattern: pattern,
        content_source: content_source,
        journalist: content_source.journalist,
        publication: content_source.publication,
        occurrence_count: matches.count,
        context_snippet: context
      )
    end
  end
end
```

### 3.4 Seed Phrase Patterns

Key phrases to track across topics:

**YIMBY/Housing:**
- "luxury housing" vs "new housing"
- "gentrification" vs "neighborhood investment"
- "affordable housing crisis" vs "zoning restrictions"
- "community opposition" vs "NIMBY resistance"

**Tech:**
- "tech bro" vs "tech worker" vs "founder"
- "disrupt" (positive or ironic)
- "move fast and break things"
- "surveillance capitalism"

**Crime/Safety:**
- "unhoused" vs "homeless" vs "vagrant"
- "property crime" vs "survival crime"
- "police violence" vs "officer-involved shooting"
- "criminal justice reform" vs "soft on crime"

**Politicians:**
- "far-right" / "far-left" / "extremist" vs "conservative" / "progressive"
- "activist judge" vs "judge ruled"
- "controversial" vs "polarizing" vs just stating the position

---

## Phase 4: Character Portrayal Analysis

### 4.1 Subject Entity Model

Track how specific people/orgs are portrayed:

```ruby
# db/migrate/xxx_create_subject_entities.rb
create_table :subject_entities do |t|
  t.string :name, null: false
  t.string :slug, null: false
  t.string :entity_type  # politician, activist, ceo, organization, group
  t.jsonb :name_variants, default: []  # ["Elon Musk", "Musk", "Tesla CEO"]
  t.jsonb :metadata, default: {}  # {party: "R", office: "none", company: "Tesla"}
  t.references :channel  # Link to channel if this is a politician/issue
  t.timestamps
end
add_index :subject_entities, :slug, unique: true
```

### 4.2 Entity Mention Model

Track every mention with sentiment/framing:

```ruby
# db/migrate/xxx_create_entity_mentions.rb
create_table :entity_mentions do |t|
  t.references :subject_entity, null: false
  t.references :content_source, null: false
  t.references :journalist
  t.references :publication

  # How they're described
  t.text :mention_context  # The sentence(s) containing the mention
  t.jsonb :descriptors, default: []  # ["controversial", "billionaire", "tech mogul"]
  t.decimal :sentiment, precision: 4, scale: 3  # -1.0 to +1.0
  t.string :framing  # positive, negative, neutral, mixed
  t.string :role_in_story  # protagonist, antagonist, expert, victim, villain

  # Position in article (prominence)
  t.boolean :in_headline, default: false
  t.boolean :in_lede, default: false
  t.integer :paragraph_position

  t.timestamps
end
add_index :entity_mentions, [:subject_entity_id, :content_source_id]
add_index :entity_mentions, [:journalist_id, :subject_entity_id]
add_index :entity_mentions, [:publication_id, :subject_entity_id]
```

### 4.3 Entity Mention Extraction Service

```ruby
# app/services/entity_mention_service.rb
class EntityMentionService
  def self.analyze(content_source)
    text = content_source.raw_content
    headline = content_source.title
    lede = extract_lede(text)

    SubjectEntity.find_each do |entity|
      mentions = find_mentions(text, entity)
      next if mentions.empty?

      mentions.each do |mention|
        # Use LLM to analyze sentiment and framing
        analysis = analyze_mention_context(mention[:context], entity)

        EntityMention.create!(
          subject_entity: entity,
          content_source: content_source,
          journalist: content_source.journalist,
          publication: content_source.publication,
          mention_context: mention[:context],
          descriptors: analysis[:descriptors],
          sentiment: analysis[:sentiment],
          framing: analysis[:framing],
          role_in_story: analysis[:role],
          in_headline: headline_mentions?(headline, entity),
          in_lede: lede.include?(mention[:text]),
          paragraph_position: mention[:paragraph]
        )
      end
    end
  end

  def self.analyze_mention_context(context, entity)
    # Haiku for speed - just extracting structured data
    prompt = <<~PROMPT
      Analyze how "#{entity.name}" is portrayed in this text:

      "#{context}"

      Extract:
      1. Descriptors used (adjectives, titles, characterizations)
      2. Sentiment (-1.0 to 1.0)
      3. Framing (positive/negative/neutral/mixed)
      4. Role in story (protagonist/antagonist/expert/victim/villain/neutral)
    PROMPT

    # Call LLM with tool_use for structured output
  end
end
```

---

## Phase 4.5: Source Tracking (Who They Quote)

One of the most telling indicators of bias: who does a journalist cite as sources?

### 4.5.1 Quoted Source Model

```ruby
# db/migrate/xxx_create_quoted_sources.rb
create_table :quoted_sources do |t|
  t.references :content_source, null: false
  t.references :journalist
  t.references :publication

  # The source
  t.string :source_name  # "John Smith", "a city official", "sources familiar"
  t.string :source_type  # named_expert, named_official, named_citizen, anonymous, document
  t.references :organization  # Link to our Organization model if applicable
  t.references :subject_entity  # Link to SubjectEntity if a known person

  # The quote
  t.text :quote_text
  t.string :quote_context  # "supporting", "opposing", "neutral", "expert_context"
  t.integer :paragraph_position
  t.boolean :in_lede, default: false

  # For tracking source diversity
  t.string :perspective  # "pro_position", "anti_position", "neutral_expert"
  t.references :channel  # What topic is this quote about?

  t.timestamps
end
add_index :quoted_sources, [:journalist_id, :organization_id]
add_index :quoted_sources, [:journalist_id, :source_type]
```

### 4.5.2 Source Balance Analysis

Track whether journalists quote both sides:

```ruby
# app/services/source_balance_service.rb
class SourceBalanceService
  def calculate_balance(journalist, channel: nil, period: 90.days)
    sources = QuotedSource.where(journalist: journalist)
    sources = sources.where(channel: channel) if channel
    sources = sources.where('created_at > ?', period.ago) if period

    # Group by organization affinity
    by_affinity = sources.includes(:organization).group_by do |s|
      if s.organization
        s.organization.affinity_classification
      else
        :unknown
      end
    end

    {
      ally_quotes: by_affinity.fetch(:strong_ally, []).count + by_affinity.fetch(:aligned, []).count,
      opposition_quotes: by_affinity.fetch(:opposed, []).count + by_affinity.fetch(:strong_opposition, []).count,
      neutral_quotes: by_affinity.fetch(:neutral, []).count,
      anonymous_count: sources.where(source_type: 'anonymous').count,
      balance_ratio: calculate_ratio(by_affinity),
      most_quoted_orgs: top_organizations(sources)
    }
  end

  # Perfect balance = 0.5, all ally = 1.0, all opposition = 0.0
  def calculate_ratio(by_affinity)
    ally = by_affinity.fetch(:strong_ally, []).count + by_affinity.fetch(:aligned, []).count
    opp = by_affinity.fetch(:opposed, []).count + by_affinity.fetch(:strong_opposition, []).count
    total = ally + opp
    return 0.5 if total == 0
    ally.to_f / total
  end
end
```

### 4.5.3 Example Output: Jill Tucker Source Analysis

```
JILL TUCKER - Education Beat Source Balance (Last 12 months)

Total Sources Quoted: 234
Anonymous Sources: 67 (29%)

By Organization Affinity:
  Strong Opposition (-50 to -100): 89 quotes (38%)
    - Coalition for Community Schools: 23
    - SF Educators for Equity: 18
    - anonymous "district sources": 48

  Neutral (0 to 24): 78 quotes (33%)
    - SFUSD official statements: 45
    - academic researchers: 33

  Strong Ally (75 to 100): 12 quotes (5%)
    - Parents for Excellence: 3
    - Asian American parents: 9

  NOT QUOTED (0 times):
    - Families for SF: 0 quotes (5,000 members)
    - GrowSF: 0 quotes
    - Any YIMBY org on school-related housing: 0

Balance Ratio: 0.12 (heavily opposition-weighted)
```

---

## Phase 4.6: Outcome Tracking (Real-World Impact)

Link media coverage to actual policy outcomes and harms.

### 4.6.1 Policy Outcome Model

```ruby
# db/migrate/xxx_create_policy_outcomes.rb
create_table :policy_outcomes do |t|
  t.string :title, null: false  # "SFUSD Eliminates Algebra in 8th Grade"
  t.text :description
  t.date :outcome_date
  t.string :outcome_type  # policy_change, election_result, budget_decision, court_ruling

  t.references :channel  # education, housing, crime, etc.
  t.string :jurisdiction  # sf, california, federal

  # Impact assessment
  t.string :impact_direction  # positive, negative, mixed (from our perspective)
  t.text :impact_description  # "Affected 5,000 students per year"
  t.jsonb :impact_metrics, default: {}  # {students_affected: 5000, years: 3}

  # Link to official records
  t.references :official_record

  t.timestamps
end
```

### 4.6.2 Coverage-Outcome Link

```ruby
# db/migrate/xxx_create_coverage_outcome_links.rb
create_table :coverage_outcome_links do |t|
  t.references :policy_outcome, null: false
  t.references :content_source, null: false
  t.references :journalist
  t.references :publication

  # How did this coverage relate to the outcome?
  t.string :relationship_type  # preceded, followed, influenced, ignored
  t.string :coverage_stance  # supportive, opposed, neutral
  t.text :analysis_notes

  # Timing
  t.integer :days_before_outcome  # negative = after

  t.timestamps
end
```

### 4.6.3 Example: Tracking Harm from Coverage

```
POLICY OUTCOME: SFUSD Eliminates 8th Grade Algebra (2014)

Coverage Analysis (12 months prior):

SF Chronicle - Jill Tucker:
  - 8 articles supporting elimination
  - 0 articles questioning impact
  - Stance: Supportive
  - Framing: "Equity-focused reform"

Measured Impact:
  - 5,000+ students/year lost accelerated math access
  - AP Calculus enrollment dropped 40%
  - Disproportionate harm to Asian and low-income students
    seeking academic acceleration
  - Policy reversed 2023 after parent outcry

Coverage-Harm Link Score: STRONG
  - One-sided coverage preceded harmful policy
  - Counter-evidence was available but not reported
  - Student outcomes measurably worse
```

---

## Phase 5: Claim Extraction & Fact-Checking

### 5.1 Claim Model

```ruby
# db/migrate/xxx_create_claims.rb
create_table :claims do |t|
  t.references :content_source, null: false
  t.references :journalist
  t.references :publication

  t.text :claim_text, null: false
  t.string :claim_type  # factual, opinion, prediction, quote, statistic
  t.string :subject_entity_name  # Who/what the claim is about
  t.date :claim_date  # When the claimed event happened
  t.string :attribution  # Who made the claim (if quoted)
  t.decimal :extraction_confidence, precision: 3, scale: 2

  # Verification
  t.string :verification_status, default: 'unverified'
    # unverified, verified_true, verified_false, verified_mixed, unverifiable
  t.jsonb :verification_sources, default: []
  t.text :verification_notes
  t.datetime :verified_at
  t.references :verified_by, foreign_key: { to_table: :users }

  # For similarity matching
  t.vector :embedding, limit: 1536
  t.datetime :embedded_at

  t.timestamps
end
add_index :claims, :claim_type
add_index :claims, :verification_status
```

### 5.2 Ground Truth: Official Records

```ruby
# db/migrate/xxx_create_official_records.rb
create_table :official_records do |t|
  t.string :record_type, null: false
    # legislation, court_filing, transcript, meeting_minutes,
    # government_report, press_release, data_release
  t.string :source_agency  # "SF Board of Supervisors", "CA Legislature"
  t.string :source_url
  t.date :record_date
  t.string :title
  t.text :summary
  t.text :full_text

  t.boolean :verified, default: false
  t.datetime :verified_at
  t.references :verified_by, foreign_key: { to_table: :users }

  t.references :channel
  t.jsonb :related_entity_ids, default: []

  t.vector :embedding, limit: 1536
  t.datetime :embedded_at

  t.timestamps
end
```

### 5.3 Claim Extraction Service

```ruby
# app/services/claim_extraction_service.rb
class ClaimExtractionService
  # Use Sonnet for nuanced claim extraction
  MODEL = AnthropicAdapter::MODEL_SONNET

  def extract_claims(content_source)
    response = llm.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: :user, content: build_prompt(content_source) }],
      tools: [claims_tool],
      tool_choice: { type: "tool", name: "extract_claims" }
    )

    parse_and_create_claims(response, content_source)
  end

  SYSTEM_PROMPT = <<~PROMPT
    Extract discrete, verifiable FACTUAL CLAIMS from news articles.

    A claim is a specific assertion that can be checked against evidence.

    EXTRACT:
    - Specific factual assertions ("The bill passed 7-4")
    - Statistics and numbers ("Crime increased 15%")
    - Quotes with attribution ("Mayor said X")
    - Cause-effect claims ("Policy X led to outcome Y")
    - Timeline claims ("This happened on DATE")

    DO NOT EXTRACT:
    - Pure opinions without factual basis
    - Vague statements ("some say", "critics argue")
    - Predictions about the future
    - Headlines (unless unique content)

    For each claim, identify:
    - The exact claim text (self-contained, verifiable)
    - Type (factual, quote, statistic)
    - Subject entity (who/what it's about)
    - Date of claimed event
    - Who made the claim (if attributed)
    - Your confidence in extraction accuracy (0-1)
  PROMPT
end
```

---

## Phase 6: Cross-Source Event Comparison

### 6.1 Event Model

A real-world occurrence that multiple outlets cover:

```ruby
# db/migrate/xxx_create_events.rb
create_table :events do |t|
  t.string :event_type  # incident, announcement, policy_change, election, protest
  t.date :event_date
  t.string :location
  t.text :canonical_summary  # Human-verified neutral description
  t.text :ai_summary  # Auto-generated

  t.references :channel
  t.references :primary_source, foreign_key: { to_table: :content_sources }

  t.integer :coverage_count, default: 0
  t.datetime :first_coverage_at
  t.datetime :last_coverage_at

  t.vector :embedding, limit: 1536

  t.timestamps
end
```

### 6.2 Event Coverage Model

How each outlet covered the event:

```ruby
# db/migrate/xxx_create_event_coverages.rb
create_table :event_coverages do |t|
  t.references :event, null: false
  t.references :content_source, null: false
  t.references :publication, null: false
  t.references :journalist

  # Headlines
  t.string :headline
  t.decimal :headline_sentiment, precision: 4, scale: 3
  t.decimal :headline_accuracy, precision: 3, scale: 2  # vs canonical summary

  # Article analysis
  t.decimal :article_sentiment, precision: 4, scale: 3
  t.string :framing_type  # neutral, positive, negative, alarmist, dismissive
  t.string :primary_frame  # "public safety", "civil rights", "economic"
  t.integer :word_count
  t.string :prominence  # front_page, section_lead, buried, brief_mention

  # Source balance
  t.jsonb :sources_cited, default: []  # [{name: "Mayor", type: "official"}, ...]
  t.decimal :source_balance, precision: 3, scale: 2  # 0-1, 0.5 = balanced

  # Omissions (claims in other coverage but missing here)
  t.jsonb :omitted_claim_ids, default: []
  t.string :omission_significance  # minor, moderate, significant, critical

  t.timestamps
end
add_index :event_coverages, [:event_id, :content_source_id], unique: true
```

### 6.3 Event Detection Service

```ruby
# app/services/event_detection_service.rb
class EventDetectionService
  SIMILARITY_THRESHOLD = 0.85
  TIME_WINDOW = 7.days

  def detect_event_for_article(content_source)
    # 1. Find similar articles via embedding
    candidates = find_similar_articles(content_source)

    # 2. Use LLM to confirm same event
    confirmed = confirm_same_event(content_source, candidates)

    # 3. Create or link to Event
    if confirmed.any?
      event = confirmed.first.event_coverages.first&.event ||
              create_event_from_articles([content_source] + confirmed)
    else
      event = create_event_from_articles([content_source])
    end

    # 4. Create EventCoverage
    create_coverage(event, content_source)
  end
end
```

---

## Phase 7: Bias Scoring & Reports

### 7.1 Aggregate Bias Metrics

```ruby
# db/migrate/xxx_create_bias_scores.rb
create_table :bias_scores do |t|
  # Polymorphic - can score journalist, publication, or content_source
  t.string :scoreable_type, null: false
  t.bigint :scoreable_id, null: false

  t.string :topic  # overall, yimby, tech, crime, etc.
  t.integer :period_days  # 30, 90, 365, null=all-time
  t.datetime :calculated_at

  # Scores
  t.integer :overall_score  # -100 to +100
  t.decimal :sentiment_avg, precision: 4, scale: 3
  t.decimal :source_balance_avg, precision: 3, scale: 2
  t.integer :loaded_language_count
  t.decimal :omission_rate, precision: 3, scale: 2

  # Breakdown
  t.jsonb :phrase_usage_counts, default: {}  # {phrase_id: count}
  t.jsonb :entity_sentiment_avgs, default: {}  # {entity_id: avg_sentiment}
  t.jsonb :framing_distribution, default: {}  # {positive: 10, negative: 30, ...}

  t.integer :article_count  # Sample size

  t.timestamps
end
add_index :bias_scores, [:scoreable_type, :scoreable_id, :topic, :period_days],
          unique: true, name: 'idx_bias_scores_unique'
```

### 7.2 Bias Calculation Service

```ruby
# app/services/bias_calculation_service.rb
class BiasCalculationService
  def calculate_journalist_score(journalist, topic: 'overall', period: 30.days)
    articles = journalist.content_sources.where('published_at > ?', period.ago)

    metrics = {
      sentiment_avg: calculate_avg_sentiment(articles),
      source_balance_avg: calculate_source_balance(articles),
      loaded_language_count: count_loaded_language(articles, journalist),
      phrase_usage: aggregate_phrase_usage(articles, journalist),
      entity_sentiments: aggregate_entity_sentiments(articles, journalist),
      framing_distribution: calculate_framing_distribution(articles)
    }

    overall_score = compute_overall_score(metrics)

    BiasScore.create!(
      scoreable: journalist,
      topic: topic,
      period_days: period.to_i / 1.day,
      calculated_at: Time.current,
      overall_score: overall_score,
      **metrics,
      article_count: articles.count
    )
  end

  def generate_journalist_report(journalist, period: 90.days)
    # Generate detailed markdown report with examples
    articles = journalist.content_sources.where('published_at > ?', period.ago)

    <<~REPORT
      # Bias Analysis: #{journalist.name}

      **Period:** Last #{period.to_i / 1.day} days
      **Articles Analyzed:** #{articles.count}
      **Publications:** #{journalist.journalist_stints.map(&:publication).map(&:name).uniq.join(', ')}

      ## Overall Bias Score: #{bias_score.overall_score}

      ## Language Patterns

      ### Most Used Loaded Phrases
      #{format_phrase_usage(journalist)}

      ### Entity Portrayal
      #{format_entity_sentiments(journalist)}

      ## Notable Examples
      #{format_examples(journalist)}
    REPORT
  end
end
```

---

## Data Model Summary

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│   Publication   │────▶│  ContentSource   │◀────│   Journalist    │
│  (outlet info)  │     │   (articles)     │     │  (byline track) │
└────────┬────────┘     └────────┬─────────┘     └────────┬────────┘
         │                       │                        │
         │              ┌────────┴─────────┐              │
         │              ▼                  ▼              │
         │     ┌─────────────┐    ┌──────────────┐        │
         │     │   Claims    │    │EntityMention │        │
         │     │ (factual)   │    │ (portrayal)  │        │
         │     └──────┬──────┘    └──────────────┘        │
         │            │                                   │
         │            ▼                                   │
         │   ┌────────────────┐                          │
         │   │ OfficialRecord │  (ground truth)          │
         │   └────────────────┘                          │
         │                                               │
         └──────────────────┬────────────────────────────┘
                            ▼
                   ┌────────────────┐
                   │  BiasScore     │
                   │ (aggregated)   │
                   └────────────────┘

┌───────────────┐     ┌───────────────────┐
│ PhrasePattern │────▶│   PhraseUsage     │
│  (templates)  │     │ (occurrences)     │
└───────────────┘     └───────────────────┘

┌───────────────┐     ┌───────────────────┐
│ SubjectEntity │────▶│  EntityMention    │
│  (people)     │     │ (how portrayed)   │
└───────────────┘     └───────────────────┘

┌───────────────┐     ┌───────────────────┐
│    Event      │────▶│  EventCoverage    │
│ (what happen) │     │ (how covered)     │
└───────────────┘     └───────────────────┘
```

---

## Cost Estimates

### LLM Costs (Monthly @ 1,000 articles/day)

| Task | Model | Est. Cost/Month |
|------|-------|-----------------|
| Claim Extraction | Sonnet | $300 |
| Entity Mention Analysis | Haiku | $90 |
| Event Detection | Haiku | $60 |
| Framing Analysis | Sonnet | $150 |
| Bias Calculation | Haiku | $90 |
| **Total LLM** | | **~$700/mo** |

### Other Costs

| Service | Est. Cost/Month |
|---------|-----------------|
| Firecrawl (30k articles) | $150 |
| OpenAI Embeddings | $30 |
| S3 Storage | $5 |
| **Total Other** | **~$185/mo** |

**Total Estimated: ~$900/month**

---

## Implementation Phases

### Phase 1: Foundation (2 weeks)
- [ ] Extend Publication with RSS feeds, outlet metadata
- [ ] RssFeedService for RSS ingestion
- [ ] ArticleVersion for change tracking
- [ ] WaybackService integration

### Phase 2: Reporter Tracking (1 week)
- [ ] Journalist model
- [ ] JournalistStint (employment history)
- [ ] BytelineExtractionService
- [ ] Link ContentSource → Journalist

### Phase 3: Language Patterns (2 weeks)
- [ ] PhrasePattern model + seed data
- [ ] PhraseUsage tracking
- [ ] PhraseDetectionService
- [ ] SubjectEntity model
- [ ] EntityMention model
- [ ] EntityMentionService

### Phase 4: Claims & Facts (2 weeks)
- [ ] Claim model
- [ ] ClaimExtractionService
- [ ] OfficialRecord model
- [ ] Claim verification workflow

### Phase 5: Event Comparison (2 weeks)
- [ ] Event model
- [ ] EventCoverage model
- [ ] EventDetectionService
- [ ] Cross-source comparison logic

### Phase 6: Scoring & Reports (2 weeks)
- [ ] BiasScore model
- [ ] BiasCalculationService
- [ ] Report generation (markdown)
- [ ] Admin UI for viewing scores

---

## Seeding Initial Data

### Priority Outlets to Track

**Legacy Media (Bay Area):**
- SF Chronicle (sfchronicle.com)
- SF Examiner (sfexaminer.com)
- SF Standard (sfstandard.com)
- Mercury News (mercurynews.com)
- East Bay Times (eastbaytimes.com)

**Independent/New Media:**
- Mission Local (missionlocal.org)
- The Frisc (thefrisc.com)
- SF Public Press (sfpublicpress.org)
- Berkeleyside (berkeleyside.org)

**State/National with Bay Coverage:**
- CalMatters (calmatters.org)
- LA Times (latimes.com)
- NY Times (nytimes.com)
- Washington Post (washingtonpost.com)

### Priority Subject Entities

**Politicians:**
- London Breed (Mayor, SF)
- Brooke Jenkins (DA, SF)
- Matt Dorsey, Rafael Mandelman, etc. (Supervisors)
- Gavin Newsom (Governor)
- Scott Wiener (State Senator)

**Organizations:**
- YIMBY Action
- GrowSF
- SPUR
- Coalition on Homelessness
- SF YIMBY
- Livable California (NIMBY)

### Priority Topics/Channels

- housing / yimby
- homelessness
- crime / public-safety
- tech-industry
- transportation
- education / schools
- local-elections

---

## Engineering Complexity Assessment

**Appropriately complex for the goal.** This is a substantial system but:

1. **Heavily leverages existing infrastructure**: ContentSource, Channel, Publication, embedding patterns
2. **Follows proven patterns**: LLM services with tool_use, batch processing, Solid Queue jobs
3. **Can be built incrementally**: Each phase delivers standalone value

**Not over-engineered because:**
- Each model maps to a clear analytical need
- LLM costs are reasonable for the value
- Can start with subset of outlets and expand

**Potential simplifications if needed:**
- Skip ArticleVersion initially (just archive once)
- Skip Event detection (just compare via embeddings manually)
- Use regex-only phrase detection (skip LLM for simple patterns)

---

## Grant-Maker Reports

**Goal:** Produce data-backed reports for journalism funders to inform their grant decisions.

### Report Types

**1. Outlet Accountability Report**
For showing funders why an outlet deserves/doesn't deserve funding:

```markdown
# SF Chronicle Education Coverage: An Analysis

## Executive Summary
Analysis of 847 articles from the SF Chronicle's education beat (2020-2024)
reveals systematic bias against academic excellence programs.

## Key Findings

### Source Balance: F
- Opposition groups quoted 4.2x more than supporters
- Parents for Excellence (5,000 members): 3 quotes total
- Coalition for Community Schools (200 members): 89 quotes

### Factual Accuracy: D
- 23 claims contradicted by SFUSD board minutes
- 8 statistics presented without context that reversed meaning
- 0 corrections issued

### Outcome Correlation: STRONG NEGATIVE
- Coverage preceded Algebra elimination (harmed 5,000+ students/year)
- Coverage preceded Lowell admissions lottery (reversed after backlash)
- Pattern: One-sided coverage → harmful policy → years of damage → reversal

### Comparison to Peers
| Metric | SF Chronicle | SF Standard | CalMatters |
|--------|--------------|-------------|------------|
| Source Balance | 0.12 | 0.48 | 0.52 |
| Factual Accuracy | 67% | 89% | 94% |
| Anonymous Sources | 29% | 12% | 8% |

## Recommendation
Current funding provides diminishing public value. Consider reallocation
to outlets with demonstrated commitment to balanced coverage.
```

**2. Journalist Dossier**
For specific reporters showing pattern of bias:

```markdown
# Journalist Profile: Jill Tucker

## Overview
- Outlet: SF Chronicle
- Beat: Education
- Articles Analyzed: 312 (2019-2024)

## Bias Metrics

### Overall Score: -72 (Adversarial)
Channel breakdown:
- Merit/Advanced Education: -85
- School Funding: -45
- Teachers Union Coverage: -60

### Language Patterns
Most-used loaded phrases (vs neutral alternatives):
| Phrase Used | Count | Neutral Alternative |
|-------------|-------|---------------------|
| "tracking" | 47 | "acceleration" |
| "elite programs" | 34 | "advanced classes" |
| "opportunity hoarding" | 23 | "academic preparation" |

### Sources Never Quoted (Despite Relevance)
- Families for SF (5,000+ members)
- Asian parent advocacy groups
- Pro-merit academics (except in opposition framing)

### Documented Inaccuracies
1. [Date]: Claimed X, board minutes show Y
2. [Date]: Statistic presented as Z, full context shows opposite
...

### Coverage-Harm Timeline
[Visual timeline showing articles → policy changes → measured harm]

## Evidence Package
- 47 article links with annotations
- Side-by-side with official records
- Source quote analysis spreadsheet
```

**3. Comparative Analysis**
For showing which outlets deserve more/less funding:

```markdown
# Bay Area Education Coverage: Comparative Analysis

## Outlets Ranked by Journalistic Quality

### Tier 1: Balanced, Accurate (Recommend Increased Funding)
1. **CalMatters** - Score: +45
   - Source balance: 0.52 (near perfect)
   - Corrections when wrong: Yes
   - Quotes all stakeholder groups

2. **SF Standard** - Score: +32
   - Newer outlet, building track record
   - Education coverage improving

### Tier 2: Mixed (Conditional Funding)
3. **Mercury News** - Score: +5
   - Regional focus, variable by reporter
   - Some excellent, some biased reporters

### Tier 3: Problematic (Funding Review Recommended)
4. **SF Chronicle** - Score: -45
   - Systematic bias on education beat
   - Source imbalance documented
   - Multiple fact-check failures

5. **Mission Local** - Score: -52
   - Single-perspective coverage
   - Advocacy journalism labeled as news

## Funding Efficiency Analysis
- Chronicle receives $X from journalism grants
- Coverage quality declining year-over-year
- Recommend redirect to emerging balanced outlets
```

### Report Generation Service

```ruby
# app/services/grant_report_service.rb
class GrantReportService
  def generate_outlet_report(publication, period: 2.years)
    articles = publication.content_sources.where('published_at > ?', period.ago)

    {
      summary: generate_executive_summary(publication, articles),
      source_balance: SourceBalanceService.new.analyze_outlet(publication, period),
      factual_accuracy: ClaimVerificationService.new.outlet_accuracy(publication),
      outcome_correlation: OutcomeTrackingService.new.outlet_impact(publication),
      peer_comparison: generate_peer_comparison(publication),
      journalist_breakdown: publication.journalists.map { |j| journalist_summary(j) },
      evidence_links: collect_evidence_links(articles),
      recommendation: generate_recommendation(publication)
    }
  end

  def generate_journalist_dossier(journalist, period: 3.years)
    # Full dossier with all evidence
  end

  def generate_comparative_report(channel:, region: 'sf')
    # Cross-outlet comparison for a topic
  end

  # Export formats
  def to_pdf(report)
    # Generate professional PDF for foundation review
  end

  def to_presentation(report)
    # Generate slide deck format
  end

  def to_data_package(report)
    # Export raw data, links, spreadsheets for verification
  end
end
```

### Evidence Package

Every claim in a report links to:
1. **Source article** (archived, with Wayback link)
2. **Official record** (if contradicted by facts)
3. **Comparison coverage** (how other outlets covered same story)
4. **Raw data** (source quote counts, phrase counts, etc.)

This makes reports defensible and verifiable - not opinion, but documented pattern.