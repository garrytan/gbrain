# Implementation Plan: Commentary Quality Detector + Routing Layer

## Claude Code Plan Mode Instructions

**Context:** The News Bias Detector is fully implemented with a two-pass LLM pipeline (Haiku → Sonnet), 20 violation categories, dual spider charts (bias + quality), and publication/writer aggregation. We're adding a parallel Commentary Quality Detector and a routing layer that determines which detector(s) fire per article.

**Scope:** This plan covers the routing layer, Commentary Quality Detector, dual-scan mode, and minimal changes to the existing News Bias system. Read the two companion documents before starting:
- `doc1_commentary_quality_detector_canon.md` — the 20 commentary categories, spider axes, and severity weights
- `doc2_news_bias_detector_changes.md` — surgical changes to the existing system

---

## Architecture: What Changes

```
                            ┌──────────────────────────┐
                            │  ROUTING LAYER (new)      │
  Article ──────────────────│  ContentClassifier        │
                            │  Determines analysis_mode │
                            └─────────┬────────────────┘
                                      │
                    ┌─────────────────┼─────────────────┐
                    │                 │                  │
                    ▼                 ▼                  ▼
              Mode: NEWS        Mode: COMMENTARY    Mode: DUAL
              (existing)        (new)               (both)
                    │                 │                  │
                    ▼                 ▼              ┌───┴───┐
           ┌──────────────┐  ┌──────────────┐       ▼       ▼
           │ NEWS PIPELINE│  │ COMMENTARY   │   NEWS    COMMENTARY
           │ Haiku→Sonnet │  │ PIPELINE     │   PIPELINE PIPELINE
           │ (unchanged)  │  │ Haiku→Sonnet │
           └──────┬───────┘  └──────┬───────┘
                  │                 │
                  ▼                 ▼
           ┌──────────────┐  ┌──────────────┐
           │bias_score     │ │(no bias_score)│
           │quality_score  │ │commentary_    │
           │violation_     │ │  quality_score│
           │  scores       │ │commentary_    │
           │bias_sub_scores│ │  violation_   │
           │quality_sub_   │ │  scores       │
           │  scores       │ │commentary_    │
           └──────────────┘ │  quality_sub_ │
                            │  scores       │
                            └──────────────┘

                    All stored on ArticleAnalysis
```

**Key design decision:** Both detectors write to the **same ArticleAnalysis model**. News scores go in existing columns. Commentary scores go in new columns. In dual mode, both sets are populated. This avoids a second model and lets all existing aggregation, views, and queries work without refactoring.

---

## Step 1: Database Migration

```ruby
class AddCommentaryAnalysisToArticleAnalyses < ActiveRecord::Migration[7.x]
  def change
    # Which detector(s) ran
    add_column :article_analyses, :analysis_mode, :string, default: 'news'
    
    # Commentary Quality Detector outputs
    add_column :article_analyses, :commentary_violation_scores, :jsonb
    add_column :article_analyses, :commentary_quality_sub_scores, :jsonb
    add_column :article_analyses, :commentary_quality_score, :integer
    
    # Index for filtering by mode
    add_index :article_analyses, :analysis_mode
  end
end
```

**Column semantics by analysis_mode:**

| analysis_mode | News columns | Commentary columns | bias_score |
|---|---|---|---|
| `'news'` | populated | nil | populated (-100 to +100) |
| `'commentary'` | nil | populated | nil (bias is the point) |
| `'dual'` | populated | populated | populated |

---

## Step 2: Outlet Configuration

Create a configuration class or YAML file for outlet routing rules. Start simple — this is a lookup table, not a service.

```ruby
# app/models/concerns/outlet_classification.rb
# or config/outlet_classification.yml

module OutletClassification
  COMMENTARY_ONLY = %w[
    garryslist.org
  ].freeze

  DUAL_SCAN = %w[
    48hills.org
    missionlocal.org
  ].freeze

  # Everything else defaults to STANDARD_NEWS behavior

  def self.mode_for(domain)
    domain = domain&.downcase&.gsub(/^www\./, '')
    if COMMENTARY_ONLY.include?(domain)
      :commentary_only
    elsif DUAL_SCAN.include?(domain)
      :dual_scan
    else
      :standard_news
    end
  end
end
```

**Later:** Move these to a database table (Publication model already exists — add an `outlet_mode` column) so it can be edited in admin UI without deploys. For now, config is fine.

---

## Step 3: Content Classifier (Routing Layer)

This determines the final `analysis_mode` for a given article.

```ruby
# app/services/content_classifier.rb
class ContentClassifier
  OPINION_URL_PATTERNS = %w[
    /opinion/ /opinions/ /editorial/ /editorials/
    /commentary/ /op-ed/ /oped/ /perspective/
    /forum/ /letters/ /letters-to-the-editor/
    /analysis/ /column/ /columns/ /columnists/
    /blog/ /blogs/
  ].freeze

  OPINION_LABEL_PATTERNS = /
    \b(opinion|commentary|editorial|op-ed|oped|perspective|
    forum|letters?\sto\sthe\seditor|analysis|column|columnist|
    guest\scommentary|contributing\sopinion)\b
  /ix

  def initialize(content_source)
    @content_source = content_source
    @publication = content_source.publication
    @url = content_source.url
  end

  def classify
    outlet_mode = OutletClassification.mode_for(domain)

    case outlet_mode
    when :commentary_only
      { analysis_mode: 'commentary', reason: 'outlet_list' }
    when :dual_scan
      if article_labeled_as_opinion?
        { analysis_mode: 'commentary', reason: 'dual_scan_outlet_labeled_opinion' }
      else
        { analysis_mode: 'dual', reason: 'dual_scan_outlet_unlabeled' }
      end
    else # :standard_news
      if article_labeled_as_opinion?
        { analysis_mode: 'commentary', reason: 'standard_news_labeled_opinion' }
      else
        { analysis_mode: 'news', reason: 'default' }
      end
    end
  end

  private

  def domain
    URI.parse(@url).host rescue nil
  end

  def article_labeled_as_opinion?
    url_indicates_opinion? || metadata_indicates_opinion?
  end

  def url_indicates_opinion?
    OPINION_URL_PATTERNS.any? { |pattern| @url.downcase.include?(pattern) }
  end

  def metadata_indicates_opinion?
    # Check whatever metadata you have on ContentSource
    # Could be article_type from Pass 1, section labels, etc.
    text = [@content_source.metadata&.dig('section'),
            @content_source.metadata&.dig('article_type'),
            @content_source.title].compact.join(' ')
    text.match?(OPINION_LABEL_PATTERNS)
  end
end
```

---

## Step 4: Commentary Quality Analyzer

Build as a parallel service to `ArticleBiasAnalyzer`. Same two-pass pattern (Haiku extraction → Sonnet judgment) but with different prompts.

```ruby
# app/services/article_commentary_analyzer.rb
class ArticleCommentaryAnalyzer
  COMMENTARY_VIOLATION_KEYS = %w[
    thesis_absence               # 1.  Thesis Absence or Incoherence
    unsupported_claims           # 2.  Unsupported Factual Claims
    strawmanning                 # 3.  Strawmanning the Opposition
    no_counterevidence           # 4.  Failure to Acknowledge Counterevidence
    evidence_claim_mismatch      # 5.  Evidence-Claim Mismatch
    cherry_picked_data           # 6.  Cherry-Picked Data
    logical_fallacy              # 7.  Logical Fallacy Deployment
    ad_hominem                   # 8.  Ad Hominem / Attack on Character
    motive_attribution           # 9.  Motive Attribution / Bad Faith
    emotional_manipulation       # 10. Emotional Manipulation Over Argument
    absent_qualifiers            # 11. Absent or Fraudulent Qualifiers
    prediction_as_fact           # 12. Prediction / Speculation Stated as Fact
    scope_inflation              # 13. Scope Inflation
    undisclosed_conflict         # 14. Undisclosed Author Conflicts
    vague_attribution            # 15. Vague or Phantom Attribution
    passive_evasion              # 16. Passive Voice Evasion of Agency
    headline_thesis_mismatch     # 17. Headline-Body Thesis Mismatch
    disproportionate_prescription # 18. Disproportionate Prescription
    manipulative_framing         # 19. Manipulative Framing Devices
    astroturf                    # 20. Astroturf / Undisclosed Sponsored
  ].freeze

  SEVERITY_WEIGHTS = {
    'strawmanning' => 1.5, 'logical_fallacy' => 1.5,
    'motive_attribution' => 1.5, 'undisclosed_conflict' => 1.5,
    'unsupported_claims' => 1.25, 'no_counterevidence' => 1.25,
    'evidence_claim_mismatch' => 1.25, 'cherry_picked_data' => 1.25,
  }.tap { |h| h.default = 1.0 }

  # ... two-pass analysis following same pattern as ArticleBiasAnalyzer
end
```

### Pass 1 Prompt (Haiku — Cheap Extraction)

The extraction pass should pull structured elements specific to argumentation:

```
Extract from this commentary/opinion article:
- thesis_statement: The author's central claim in one sentence
- evidence_items: [{claim, type (empirical/anecdotal/expert/data), source_cited (bool), source_name}]
- opponent_characterizations: [{who, how_described, direct_quote (bool)}]
- prescriptive_statements: [sentences where author says what should be done]
- emotional_appeals: [{sentence, emotion_type}]
- attribution_phrases: [{phrase, specific_source_named (bool)}]
- hedging_language: [{sentence, has_qualifier (bool)}]
- future_predictions: [{sentence, attributed (bool), hedged (bool)}]
- author_affiliations: [mentioned affiliations, credentials, disclosures]
- article_structure: {headline, opening_thesis, body_claims, closing_thesis}
```

### Pass 2 Prompt (Sonnet — Judgment)

The judgment pass scores all 20 commentary violations. Critical additions to the system prompt:

```
You are evaluating the QUALITY of this commentary/opinion piece. 
You are NOT penalizing the author for having a point of view.
Opinion is expected and legitimate in commentary.

You ARE evaluating whether the persuasion is honest and rigorous:
- Does the author reason validly?
- Does the author engage the opposition fairly (steelman, not strawman)?
- Are factual claims supported with evidence?
- Are predictions and universal claims appropriately hedged?
- Is emotional appeal supplementing or replacing argument?
- Are conflicts of interest disclosed?

A passionately argued, well-reasoned op-ed with clear evidence and honest 
engagement with counterarguments should score near zero on all categories.

For categories 3, 7, 8, and 19: you MUST name the specific sub-type detected.
```

The output format mirrors the news detector:

```json
{
  "commentary_violation_scores": {
    "thesis_absence": {"severity": 0, "evidence": []},
    "strawmanning": {"severity": 2, "evidence": ["..."], "sub_type": "Strawman — weakened version"},
    ...
  },
  "commentary_quality_score": 65,
  "figure_sentiments": [...],
  "topic_tags": [...]
}
```

---

## Step 5: Commentary Spider Scoring

Add a `CommentarySpiderScoring` concern parallel to the existing `SpiderScoring`.

```ruby
# app/models/concerns/commentary_spider_scoring.rb
module CommentarySpiderScoring
  extend ActiveSupport::Concern

  COMMENTARY_QUALITY_AXES = {
    thesis_coherence:       %w[thesis_absence evidence_claim_mismatch headline_thesis_mismatch],
    evidentiary_rigor:      %w[unsupported_claims cherry_picked_data scope_inflation vague_attribution],
    logical_validity:       %w[logical_fallacy absent_qualifiers prediction_as_fact],
    opponent_engagement:    %w[strawmanning no_counterevidence],
    intellectual_integrity: %w[ad_hominem motive_attribution],
    rhetorical_fairness:    %w[emotional_manipulation manipulative_framing],
    transparency:           %w[undisclosed_conflict passive_evasion astroturf],
    prescription_fit:       %w[disproportionate_prescription],
  }.freeze

  def compute_commentary_quality_sub_scores
    return unless commentary_violation_scores.present?

    COMMENTARY_QUALITY_AXES.transform_values do |violation_keys|
      max_severity = violation_keys.map { |k|
        commentary_violation_scores.dig(k, 'severity').to_i
      }.max
      # Same formula as news quality spider: 100 - max_severity * 33
      [100 - (max_severity * 33), 0].max
    end
  end
end
```

Wire into `ArticleAnalysis` model:

```ruby
class ArticleAnalysis < ApplicationRecord
  include SpiderScoring              # existing
  include CommentarySpiderScoring    # new

  before_save :compute_spiders

  def compute_spiders
    # Existing news spiders (only if news or dual mode)
    if violation_scores.present?
      self.bias_sub_scores = compute_bias_sub_scores
      self.quality_sub_scores = compute_quality_sub_scores
    end
    # Commentary spider (only if commentary or dual mode)
    if commentary_violation_scores.present?
      self.commentary_quality_sub_scores = compute_commentary_quality_sub_scores
    end
  end
end
```

---

## Step 6: Integrate Routing into the Analysis Job

Modify `ArticleBiasAnalysisJob` (or create a new orchestrator):

```ruby
class ArticleAnalysisJob < ApplicationJob
  def perform(content_source_id)
    content_source = ContentSource.find(content_source_id)
    analysis = ArticleAnalysis.find_or_initialize_by(content_source: content_source)

    # Step 1: Route
    classification = ContentClassifier.new(content_source).classify
    analysis.analysis_mode = classification[:analysis_mode]

    # Step 2: Run appropriate detector(s)
    case analysis.analysis_mode
    when 'news'
      run_news_analysis!(analysis, content_source)
      # Check for Category 10 escalation
      if analysis.violation_scores.dig('unlabeled_opinion', 'severity').to_i >= 2
        analysis.analysis_mode = 'dual'
        run_commentary_analysis!(analysis, content_source)
      end
    when 'commentary'
      run_commentary_analysis!(analysis, content_source)
    when 'dual'
      run_news_analysis!(analysis, content_source)
      run_commentary_analysis!(analysis, content_source)
    end

    analysis.save!
    MentionExtractor.new(analysis).extract! # existing
  end

  private

  def run_news_analysis!(analysis, content_source)
    # Existing ArticleBiasAnalyzer logic — unchanged
    ArticleBiasAnalyzer.new(content_source).analyze_into(analysis)
  end

  def run_commentary_analysis!(analysis, content_source)
    ArticleCommentaryAnalyzer.new(content_source).analyze_into(analysis)
  end
end
```

---

## Step 7: Publication Aggregation Updates

`PublicationAnalyticsService` needs to handle mixed-mode analyses.

**New aggregations to add:**

```ruby
# In PublicationAnalyticsService

def commentary_stats
  commentary_analyses = analyses.where(analysis_mode: ['commentary', 'dual'])
                                .where.not(commentary_quality_score: nil)
  {
    total_commentary_analyzed: commentary_analyses.count,
    avg_commentary_quality: commentary_analyses.average(:commentary_quality_score)&.round,
    commentary_violation_fingerprint: compute_commentary_fingerprint(commentary_analyses),
    commentary_quality_distribution: compute_quality_tiers(commentary_analyses, :commentary_quality_score),
  }
end

def dual_scan_stats
  dual = analyses.where(analysis_mode: 'dual')
  {
    total_dual_scanned: dual.count,
    # Articles that scored poorly as news AND as commentary — genuinely bad
    dual_poor: dual.where('quality_score < 40 AND commentary_quality_score < 40').count,
    # Articles that scored poorly as news but well as commentary — competent advocacy mislabeled as news
    mislabeled_advocacy: dual.where('quality_score < 40 AND commentary_quality_score >= 60').count,
  }
end
```

The `mislabeled_advocacy` metric is particularly powerful for the Garry's List product. It answers: "How often does this outlet publish competent opinion pieces disguised as news?"

---

## Step 8: UI Changes

### Single Article View (`show.html.erb`)

When `analysis_mode == 'commentary'` or `'dual'`:
- Show the Commentary Quality Spider (8 axes) alongside or instead of the News spiders
- Show commentary_violation_scores with the named sub-types for categories 3, 7, 8, 19
- Show `commentary_quality_score` instead of (or alongside) `quality_score`
- When dual mode: show both sets side by side with a synthesis line

**Synthesis line for dual-scan articles:**

```ruby
def dual_scan_synthesis(analysis)
  news_q = analysis.quality_score
  comm_q = analysis.commentary_quality_score
  
  if news_q < 40 && comm_q >= 60
    "Presented as news but functions as commentary. Weak journalism, decent opinion."
  elsif news_q < 40 && comm_q < 40
    "Poor quality as either news or commentary."
  elsif news_q >= 60 && comm_q >= 60
    "Competent as both news and commentary."
  elsif news_q >= 60
    "Solid journalism."
  else
    "Mixed signals — review violation details."
  end
end
```

### Publication Dashboard (`publication.html.erb`)

Add a new section or tab:
- Commentary Quality Spider (averaged across commentary-mode articles)
- Commentary violation fingerprint (parallel to news violation fingerprint)
- Dual-scan breakdown: how many articles were news-only, commentary-only, dual
- Mislabeled advocacy count and examples

### New Partial: `_commentary_spider_chart.html.erb`

Same radar chart component as existing spider charts, fed by `commentary_quality_sub_scores`. Axes labeled:

```
thesis_coherence       → "Thesis Coherence"
evidentiary_rigor      → "Evidentiary Rigor"
logical_validity       → "Logical Validity"
opponent_engagement    → "Opponent Engagement"
intellectual_integrity → "Intellectual Integrity"
rhetorical_fairness    → "Rhetorical Fairness"
transparency           → "Transparency"
prescription_fit       → "Prescription Fit"
```

---

## Step 9: Garry's List Self-Application

Garry's List content (`garryslist.org`) is classified `commentary_only`. This means:
- No bias_score (we don't pretend to be unbiased)
- Commentary Quality Score tells us if our own writing is intellectually honest
- The Commentary Quality Spider shows our strengths and weaknesses as opinion writers

**Transparency play:** Consider publishing commentary quality scores alongside Garry's List blog posts. "We scored 78/100 on our own intellectual honesty rubric. Here's where we fell short." Nobody else does this.

---

## Step 10: Calibration & Testing

### Test Matrix

| Article | Expected Mode | Expected Behavior |
|---|---|---|
| SF Chronicle news article | news | News detector only, no commentary columns |
| SF Chronicle editorial page | commentary | Commentary detector only, no bias_score |
| SF Chronicle "Analysis" label | commentary | Commentary detector only |
| 48 Hills news article | dual | Both detectors fire; expect high news bias, check commentary quality |
| 48 Hills labeled opinion | commentary | Commentary detector only |
| Mission Local investigative piece | dual | Both detectors; should score OK on news detector |
| Mission Local advocacy-as-news | dual | Both detectors; expect Category 10 flag + low news quality |
| Garry's List blog post | commentary | Commentary detector only; self-score |
| Economist editorial | commentary | Should score near-zero on most categories (calibration gold standard) |

### Calibration Articles

**High-quality commentary (target: commentary_quality_score ≥ 80):**
- The Economist leader columns
- Atlantic "Ideas" pieces by strong writers
- Well-sourced, hedged, counterargument-engaging op-eds

**Low-quality commentary (target: commentary_quality_score ≤ 30):**
- 48 Hills editorials with strawmanning, bad faith attribution, unsourced claims
- Social media thread-style takes with zero evidence
- Think-tank placements with undisclosed conflicts

**Dual-scan calibration (mislabeled advocacy):**
- 48 Hills "news" articles that are actually opinion
- Mission Local articles that triggered Category 10 in current system

---

## Summary: Files to Create/Modify

### New Files

| File | Purpose |
|---|---|
| `db/migrate/xxx_add_commentary_analysis.rb` | Add columns to article_analyses |
| `config/outlet_classification.yml` or `app/models/concerns/outlet_classification.rb` | Outlet routing config |
| `app/services/content_classifier.rb` | Routing layer |
| `app/services/article_commentary_analyzer.rb` | Two-pass Commentary Quality analysis |
| `app/models/concerns/commentary_spider_scoring.rb` | 8-axis commentary quality spider |
| `app/views/admin/news_bias/_commentary_spider_chart.html.erb` | Radar chart partial |

### Modified Files

| File | Change |
|---|---|
| `app/models/article_analysis.rb` | Include CommentarySpiderScoring, update compute_spiders |
| `app/jobs/article_bias_analysis_job.rb` | Add routing + commentary analysis path (or create new orchestrator job) |
| `app/services/publication_analytics_service.rb` | Add commentary_stats, dual_scan_stats methods |
| `app/views/admin/news_bias/show.html.erb` | Show commentary scores when applicable |
| `app/views/admin/news_bias/publication.html.erb` | Add commentary section |
| `app/models/concerns/spider_scoring.rb` | Add NEWS_SEVERITY_WEIGHTS constant (optional) |

### Not Modified

| File | Why |
|---|---|
| `app/services/article_bias_analyzer.rb` | Existing news analyzer unchanged |
| All existing LLM prompts for news detection | Unchanged |
| All existing spider chart mappings | Unchanged |
| All existing aggregation scopes | Unchanged — new scopes added alongside |
| All existing routes/controllers | Just conditionally show new data |
