# News Bias Detector: Changes for Dual-Detector System

## Targeted Refinements Only — No Category Changes

The existing News Bias Detector implementation is solid. The 20 violation categories, detection logic, two-pass LLM pipeline, spider chart mappings, and publication/writer aggregation all remain unchanged. These are surgical additions to support the Commentary Quality Detector running alongside it.

---

## Change 1: Add Severity Weight Tiers to Violation Scoring

**Why:** The Commentary Detector weights violations by tier (Critical ×1.5, High ×1.25, Standard ×1.0). The News Detector should adopt the same structure for scoring parity so weighted totals are comparable across detectors.

**News Detector Weight Tiers:**

| Tier | Multiplier | Violations | Rationale |
|---|---|---|---|
| **Critical** | ×1.5 | `unlabeled_opinion`, `undisclosed_conflict`, `news_pr_blur` | The article is misrepresenting *what it is* |
| **High** | ×1.25 | `editorializing`, `source_imbalance`, `missing_seek_response`, `missing_context`, `cherry_picked_data` | Core fairness and accuracy failures |
| **Standard** | ×1.0 | All other 12 violations | Important but less fundamental |

**Implementation:**

Add to `SpiderScoring` concern or `ArticleBiasAnalyzer`:

```ruby
NEWS_SEVERITY_WEIGHTS = {
  # Critical (×1.5)
  'unlabeled_opinion' => 1.5,
  'undisclosed_conflict' => 1.5,
  'news_pr_blur' => 1.5,
  # High (×1.25)
  'editorializing' => 1.25,
  'source_imbalance' => 1.25,
  'missing_seek_response' => 1.25,
  'missing_context' => 1.25,
  'cherry_picked_data' => 1.25,
  # Standard (×1.0) — everything else
}.tap { |h| h.default = 1.0 }
```

Add a `weighted_violation_total` computed alongside existing totals:

```ruby
def weighted_violation_total
  violation_scores.sum do |key, data|
    severity = data['severity'] || 0
    severity * NEWS_SEVERITY_WEIGHTS[key]
  end
end
```

Store as a new column or compute on read — your call. The existing `quality_score` (0-100) and `bias_score` (-100 to +100) remain primary. The weighted total is additional signal for cross-detector comparison.

**No changes to:** The 20 category definitions, LLM prompts, spider chart axes, or existing scores.

---

## Change 2: Add `analysis_mode` Column to `ArticleAnalysis`

**Why:** Need to track whether an article was analyzed as news-only, commentary-only, or dual-scanned.

```ruby
# Migration
add_column :article_analyses, :analysis_mode, :string, default: 'news'
# Values: 'news', 'commentary', 'dual'
```

For existing records, default is `'news'` — all current analyses were news-mode.

---

## Change 3: Add Commentary Violation Scores and Spider Columns

**Why:** In dual-scan mode (and commentary-only mode), we need to store the Commentary Quality Detector's 20 violation scores and 8-axis spider separately from the news scores.

```ruby
# Migration
add_column :article_analyses, :commentary_violation_scores, :jsonb
add_column :article_analyses, :commentary_quality_sub_scores, :jsonb
add_column :article_analyses, :commentary_quality_score, :integer
```

**Schema after migration:**

| Field | News Mode | Commentary Mode | Dual Mode |
|---|---|---|---|
| `bias_score` (-100 to +100) | ✅ populated | `nil` — no direction for commentary | ✅ populated |
| `quality_score` (0-100) | ✅ populated | `nil` — use commentary_quality_score | ✅ populated |
| `violation_scores` (JSONB) | ✅ 20 news violations | `nil` | ✅ 20 news violations |
| `bias_sub_scores` (JSONB) | ✅ 8 bias axes | `nil` | ✅ 8 bias axes |
| `quality_sub_scores` (JSONB) | ✅ 8 news quality axes | `nil` | ✅ 8 news quality axes |
| `commentary_violation_scores` (JSONB) | `nil` | ✅ 20 commentary violations | ✅ 20 commentary violations |
| `commentary_quality_sub_scores` (JSONB) | ✅ 8 commentary quality axes | `nil` | ✅ 8 commentary quality axes |
| `commentary_quality_score` (0-100) | `nil` | ✅ populated | ✅ populated |

In dual mode, **both** news and commentary columns are populated — that's the whole point. The reader sees: "Here's how this article performs as news, and here's how it performs as opinion."

---

## Change 4: Category 10 (`unlabeled_opinion`) as Routing Escalation Signal

**Why:** When a `standard_news` outlet's article triggers Category 10 at severity 2+, it means the News Detector itself is saying "this isn't really news, it's opinion." That should automatically trigger a Commentary Quality analysis too.

**Implementation:**

After the existing two-pass analysis completes, check:

```ruby
# In ArticleBiasAnalysisJob or ArticleBiasAnalyzer
if analysis_mode == 'news' && 
   violation_scores.dig('unlabeled_opinion', 'severity').to_i >= 2
  # Escalate to dual-scan
  self.analysis_mode = 'dual'
  run_commentary_analysis!  # Queue the commentary pass
end
```

Log these escalations. If a publication consistently triggers Category 10 escalations, consider moving it to the `dual_scan` outlet list.

---

## Change 5: No Other Changes

The following remain exactly as implemented:

- 20 VIOLATION_KEYS and their definitions
- Two-pass LLM pipeline (Haiku extraction → Sonnet judgment)
- Bias Spider (8 axes) and Quality Spider (8 axes) mappings
- `bias_score` calibration anchors (-100 to +100)
- `quality_score` calculation (0-100)
- Figure sentiments, topic tags, implied beliefs
- Publication aggregation (PublicationAnalyticsService)
- Writer profiles (WriterProfileService)
- All existing views, controllers, routes
- All rake tasks
