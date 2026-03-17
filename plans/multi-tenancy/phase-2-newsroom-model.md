---
status: shipped
branch: bradgessler/outlets
---

# Phase 2c: Newsroom Model

**Goal:** Posts have an owner. Admins can assign posts to a newsroom. Homepage shows posts for the current outlet's newsroom.

**Depends on:** Phase 1 (outlet modules, Current.outlet)

## What Ships

1. **`newsrooms` table** — seeded with GL + RA in migration
2. **Newsroom model** — `has_many :posts`, `outlet_module` for Ruby binding
3. **`newsroom_id` on posts** — nullable → backfill to GL → NOT NULL
4. **`Current.newsroom`** set per-request from outlet
5. **Newsroom dropdown on post edit** — admin picks which newsroom a post belongs to
6. **Homepage scoped by newsroom** — `Post.where(newsroom: Current.newsroom).published`

## What Does NOT Ship

- `newsroom_id` on other tables (writing_voices, x_accounts, etc.) — those stay per-user, add later when RA has its own pipeline
- AppConstants.site_* migration — defer to when we actually need per-outlet URLs in services
- NewsroomScoped concern — overkill for one table, just use `belongs_to :newsroom` directly
- Feature gates — outlet.feature? already works, controller concern comes later
- Admin newsroom switcher — admin sees all newsrooms for now

## newsrooms Table

```
newsrooms:
  id: bigint PK
  name: string NOT NULL           # "Garry's List", "Root Access"
  slug: string NOT NULL UNIQUE    # "garrys-list", "root-access"
  outlet: string NOT NULL UNIQUE  # "GarrysList", "RootAccess" — maps to Outlets:: module
  created_at, updated_at
```

Seed in migration (not seeds.rb — code depends on these records):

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

## newsroom_id on posts

```ruby
class AddNewsroomIdToPosts < ActiveRecord::Migration[8.0]
  def up
    add_reference :posts, :newsroom, null: true, foreign_key: true

    gl = Newsroom.find_by!(slug: "garrys-list")
    execute "UPDATE posts SET newsroom_id = #{gl.id} WHERE newsroom_id IS NULL"

    change_column_null :posts, :newsroom_id, false
  end

  def down
    remove_reference :posts, :newsroom
  end
end
```

## Newsroom Model

```ruby
class Newsroom < ApplicationRecord
  has_many :posts

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true
  validates :outlet, presence: true, uniqueness: true

  def outlet_module
    Outlets::Hosted.for_host(outlet_module_host)
  end

  private

  # Resolve outlet module without constantize — use the Hosted registry
  def outlet_module_host
    Outlets::Hosted.all.find { |o| o.name.demodulize == outlet }&.host
  end
end
```

## Current.newsroom

```ruby
# app/models/current.rb
class Current < ActiveSupport::CurrentAttributes
  attribute :session, :registration_ip, :outlet, :newsroom
  delegate :user, to: :session, allow_nil: true
end
```

```ruby
# app/controllers/application_controller.rb
def set_current_outlet
  if Rails.env.development? && session[:dev_outlet].present?
    Current.outlet = Outlets::Hosted.for_host(session[:dev_outlet])
  else
    Current.outlet = Outlets::Hosted.for_host(request.host)
  end
  prepend_view_path(Current.outlet.view_path) if Current.outlet.view_path
  Current.newsroom = Newsroom.find_by(outlet: Current.outlet.name.demodulize)
end
```

`find_by` not `find_by!` — graceful nil if newsroom doesn't exist yet (e.g., test env without migrations).

## Homepage Scoping

```ruby
# app/controllers/pages_controller.rb — in load_homepage_content
# Change Post.published to Post.where(newsroom: Current.newsroom).published
# (or Post.all if Current.newsroom is nil for backwards compat)
```

## Admin: Newsroom Dropdown on Post Edit

Add a newsroom select to the post form. Default to GL. Same pattern as the writing_voice selector.

```erb
<%= form.select :newsroom_id, Newsroom.all.map { |n| [n.name, n.id] },
    { selected: form.object.newsroom_id || Newsroom.find_by(slug: "garrys-list")&.id },
    class: "..." %>
```

## Files to Create

| File | What |
|------|------|
| `db/migrate/xxx_create_newsrooms.rb` | Table + seed |
| `db/migrate/xxx_add_newsroom_id_to_posts.rb` | FK + backfill + NOT NULL |
| `app/models/newsroom.rb` | Model |
| `test/models/newsroom_test.rb` | Tests |

## Files to Modify

| File | Change |
|------|--------|
| `app/models/current.rb` | Add `newsroom` attribute |
| `app/models/post.rb` | `belongs_to :newsroom` |
| `app/controllers/application_controller.rb` | Set `Current.newsroom` in `set_current_outlet` |
| `app/controllers/pages_controller.rb` | Scope homepage by newsroom |
| Post edit view | Add newsroom dropdown |
| `test/test_helper.rb` | Set default newsroom in setup |

## Tests

- Newsroom model: validations, outlet_module binding
- Post belongs_to newsroom
- Homepage shows only current newsroom's posts
- Admin can change post newsroom
- Default newsroom is GL for new posts
- Existing posts backfilled to GL
