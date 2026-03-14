# Phase 2: Newsroom Model + Content Scoping

**Goal:** Content has an owner. Posts, voices, X accounts belong to a newsroom. Background jobs can resolve the correct outlet from a record's newsroom.

**Depends on:** Phase 1 (outlet modules exist, Current.outlet set per-request)

## What Ships

1. **`newsrooms` table** + Newsroom model
2. **`newsroom_id` FK** on content tables (posts, writing_voices, writing_contexts, x_accounts, x_threads, article_ideas)
3. **NewsroomScoped concern** for shared scoping behavior
4. **`Current.newsroom`** set per-request from outlet
5. **`Newsroom#outlet_module`** — DB → Ruby binding
6. **AppConstants.site_* migration** — per-tenant config moves to outlet modules

## newsrooms Table

```
newsrooms:
  id: bigint PK
  name: string NOT NULL           # "Garry's List", "Root Access"
  slug: string NOT NULL UNIQUE    # "garrys-list", "root-access"
  outlet: string NOT NULL UNIQUE  # "GarrysList", "RootAccess" — maps to Outlets:: module
  created_at, updated_at
```

Seed both newsrooms in the migration (not in seeds.rb — code depends on these records existing).

```ruby
class CreateNewsrooms < ActiveRecord::Migration[8.0]
  def up
    create_table :newsrooms do |t|
      t.string :name, null: false
      t.string :slug, null: false
      t.string :outlet, null: false
      t.timestamps
    end
    add_index :newsrooms, :slug, unique: true
    add_index :newsrooms, :outlet, unique: true

    Newsroom.create!(name: "Garry's List", slug: "garrys-list", outlet: "GarrysList")
    Newsroom.create!(name: "Root Access", slug: "root-access", outlet: "RootAccess")
  end

  def down
    drop_table :newsrooms
  end
end
```

## Newsroom Model

```ruby
class Newsroom < ApplicationRecord
  has_many :posts
  has_many :writing_voices
  has_many :writing_contexts
  has_many :x_accounts
  has_many :x_threads
  has_many :article_ideas

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true
  validates :outlet, presence: true, uniqueness: true

  def outlet_module
    "Outlets::#{outlet}".constantize
  end
end
```

## newsroom_id on Content Tables

| Table | Why |
|-------|-----|
| `posts` | Which newsroom authored this |
| `writing_voices` | Voice profiles are per-newsroom |
| `writing_contexts` | Article engines per-newsroom |
| `x_accounts` | X accounts feed a specific newsroom |
| `x_threads` | Threads belong to a newsroom's pipeline |
| `article_ideas` | Pipeline ideas per-newsroom |

**Migration strategy:** Add nullable → backfill all existing records to GL newsroom → add NOT NULL constraint + index + FK.

```ruby
class AddNewsroomIdToContentTables < ActiveRecord::Migration[8.0]
  def up
    tables = %i[posts writing_voices writing_contexts x_accounts x_threads article_ideas]

    tables.each do |table|
      add_reference table, :newsroom, null: true, foreign_key: true
    end

    # Backfill: all existing records belong to GL
    gl = Newsroom.find_by!(slug: "garrys-list")
    tables.each do |table|
      execute "UPDATE #{table} SET newsroom_id = #{gl.id} WHERE newsroom_id IS NULL"
    end

    # Now enforce NOT NULL
    tables.each do |table|
      change_column_null table, :newsroom_id, false
      add_index table, :newsroom_id unless index_exists?(table, :newsroom_id)
    end
  end

  def down
    %i[posts writing_voices writing_contexts x_accounts x_threads article_ideas].each do |table|
      remove_reference table, :newsroom
    end
  end
end
```

## NewsroomScoped Concern

```ruby
# app/models/concerns/newsroom_scoped.rb
module NewsroomScoped
  extend ActiveSupport::Concern

  included do
    belongs_to :newsroom
    scope :for_newsroom, ->(nr) { where(newsroom: nr) }
    scope :for_current_newsroom, -> {
      Current.newsroom ? where(newsroom: Current.newsroom) : all
    }
  end
end
```

No `default_scope`. Explicit scoping only. `for_current_newsroom` falls back to `all` when Current.newsroom is nil (console, tests, background jobs without context).

Include in models:
```ruby
class Post < ApplicationRecord
  include NewsroomScoped
  # ...
end
```

## Current.newsroom

```ruby
# app/models/current.rb
class Current < ActiveSupport::CurrentAttributes
  attribute :session
  attribute :registration_ip
  attribute :outlet
  attribute :newsroom

  delegate :user, to: :session, allow_nil: true
end
```

```ruby
# app/controllers/application_controller.rb (update set_current_outlet)
def set_current_outlet
  Current.outlet = Outlets.for_host(request.host)
  Current.newsroom = Newsroom.find_by!(outlet: Current.outlet.name.demodulize)
end
```

## AppConstants Migration

Per-tenant config moves from `config/constants.yml` → outlet modules:

| AppConstants method | Moves to | Notes |
|----|----|----|
| `site_host` | `Outlets::*.host` | 6 app call sites + tests |
| `site_base_url` | `Outlets::*.base_url` | 3 app call sites + tests |
| `reply_domain` | `Outlets::*.reply_domain` | 4 call sites |
| `short_url_host` | `Outlets::*.short_url_host` | 4 call sites |

Call sites in app code use `Current.outlet.*` when in request context, or `record.newsroom.outlet_module.*` in background jobs.

Hardcoded `"garryslist.org"` strings in x_thread_tools also get migrated.

AppConstants keeps truly global config: chunking, RAG, LLM limits, mosaic, captain, rate limiting, etc.

## Newsroom#outlet_module (DB → Ruby binding)

```ruby
# Background job usage:
post.newsroom.outlet_module.base_url  # → "https://garryslist.org"
post.newsroom.outlet_module.host      # → "garryslist.org"
```

## Files to Create

| File | What |
|------|------|
| `db/migrate/xxx_create_newsrooms.rb` | newsrooms table + seed |
| `db/migrate/xxx_add_newsroom_id_to_content_tables.rb` | FKs + backfill + NOT NULL |
| `app/models/newsroom.rb` | Newsroom model |
| `app/models/concerns/newsroom_scoped.rb` | Shared concern |

## Files to Modify

| File | Change |
|------|--------|
| `app/models/current.rb` | Add `newsroom` attribute |
| `app/models/post.rb` | `include NewsroomScoped` |
| `app/models/writing_voice.rb` | `include NewsroomScoped` |
| `app/models/writing_context.rb` | `include NewsroomScoped` |
| `app/models/x_account.rb` | `include NewsroomScoped` |
| `app/models/x_thread.rb` | `include NewsroomScoped` |
| `app/models/article_idea.rb` | `include NewsroomScoped` |
| `app/controllers/application_controller.rb` | Set `Current.newsroom` in `set_current_outlet` |
| `app/models/post.rb` | `article_url` uses outlet instead of AppConstants |
| `app/models/short_link.rb` | `short_url` uses outlet |
| `app/models/user_email.rb` | `reply_to_address` uses outlet |
| `app/services/link_card_renderer.rb` | Uses outlet |
| `app/services/response_prompt_builder.rb` | Uses outlet |
| `app/services/inbound_email_handler.rb` | Uses outlet |
| `app/services/x_thread_tools/create_thread_tool.rb` | Replace hardcoded "garryslist.org" |
| `app/services/x_thread_tools/get_thread_examples_tool.rb` | Replace hardcoded URLs |
| `app/constraints/short_url_constraint.rb` | Check against all outlet short hosts |
| `app/controllers/short_links_controller.rb` | Redirect to correct outlet host |
| `config/constants.yml` | Remove `site:` section |
| `config/initializers/constants.rb` | Remove `site_*` methods |

## Tests

- Newsroom model tests (validations, outlet_module binding)
- NewsroomScoped concern tests (scoping, for_current_newsroom fallback when nil)
- Migration test: all existing records backfilled to GL newsroom
- Post#article_url returns correct URL per newsroom
- ShortUrlConstraint matches any outlet's short host
- Background job resolves outlet via newsroom FK

## Open Questions

- [ ] Should `x_posts` also get `newsroom_id`? Currently scoped via `x_account.newsroom_id` — indirect but works.
- [ ] `WritingContext.is_global` — global to all newsrooms, or global within one newsroom?
