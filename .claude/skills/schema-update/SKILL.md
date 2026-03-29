# /schema-update — Maintain schema annotations and docs

Update model annotations and regenerate docs/schema/ after migrations,
new models, or when drift is detected. Write-heavy. Run after migrations.

## Workflow

### 1. DETECT drift
Run the drift test to find gaps:
```bash
bin/test-lane test/docs/schema_annotation_test.rb
```

This checks:
- Every AR model has `== Data Documentation ==` section
- Every model is in `config/schema_domains.yml`
- JSONB columns have annotations
- Status columns have annotations
- Models with STATUSES/enum :status have `== Status Lifecycle ==` section

### 2. ANNOTATE gaps
For each failing model:

1. Read the model file to understand its purpose
2. Introspect columns: `bin/rails runner "ModelName.columns.each { |c| puts \"#{c.name} | #{c.type}\" }"`
3. For unclear columns, query the database:
   - `bin/gl sql "SELECT DISTINCT column_name FROM table LIMIT 20"` — actual values
   - `bin/gl --prod sql "..."` — production data when dev is sparse
4. Add `== Data Documentation ==` annotation inside the class definition

### Annotation format
```ruby
class Model < ApplicationRecord
  # == Data Documentation ==
  # 1-2 sentence description.
  #
  # == Status Lifecycle ==  (only if model has status/enum)
  # state → state → state
  #
  # == Key Columns ==
  # column_name: Type. Description. For JSONB: include schema.
  # ...every column except id, created_at, updated_at...
  #
  # == Quirks ==  (only if non-obvious behavior exists)
  # - quirk description
  #
  # == Non-Standard FKs ==  (only if FKs don't follow model_id pattern)
  # column_id → TargetModel (explanation)
```

### 3. Update domain config
If new models were added, add them to `config/schema_domains.yml` in the appropriate domain.

### 4. REGENERATE docs
```bash
bin/rails schema:scaffold
```
This regenerates `docs/schema/*.md` from annotations. Query Recipes sections are preserved.

### 5. VERIFY
```bash
bin/test-lane test/docs/schema_annotation_test.rb
```
All 5 tests must pass (0 failures, 0 errors).

### 6. Commit
Stage model files + domain config + generated docs together.
