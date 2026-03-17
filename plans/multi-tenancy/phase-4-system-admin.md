---
status: archived
branch: n/a
superseded_by: phase-4-features-and-roles.md
---

# Phase 4: System Admin Refactor

**Goal:** The current `/admin` panel becomes a system-level admin that manages all newsrooms, outlets, and platform config. Distinct from the newsroom-level admin (Phase 3).

**Depends on:** Phase 3 (newsroom roles and newsroom admin exist)

## What Ships

1. **System admin authorization** — only `user.admin?` (existing flag) accesses `/admin`
2. **Cross-newsroom views** — admin can see content from all newsrooms, switch context
3. **Newsroom management UI** — create/edit newsrooms, assign roles
4. **Outlet configuration UI** — view outlet config, manage hostname mappings

## System Admin vs Newsroom Admin

| Capability | System Admin (`/admin`) | Newsroom Admin (`/newsroom`) |
|-----------|------------------------|------------------------------|
| See all newsrooms' content | Yes | No — scoped to one |
| Manage users + roles | Yes (all) | Yes (own newsroom only) |
| Create/delete newsrooms | Yes | No |
| Manage outlet config | Yes | No |
| Platform settings | Yes | No |
| Content pipeline | Yes (all) | Yes (own) |
| Switch newsroom context | Yes (dropdown) | No (determined by hostname) |

## Admin Newsroom Switcher

```ruby
# app/controllers/admin/base_controller.rb
before_action :set_admin_newsroom

def set_admin_newsroom
  if params[:newsroom_id].present?
    session[:admin_newsroom_id] = params[:newsroom_id]
  end

  # Admin can override Current.newsroom via session
  if session[:admin_newsroom_id].present?
    Current.newsroom = Newsroom.find_by(id: session[:admin_newsroom_id]) || Current.newsroom
  end
end
```

Dropdown in admin nav showing all newsrooms. "All Newsrooms" option shows unscoped data.

## Scoping Admin Views

Admin views that show newsroom-scoped content add `.for_current_newsroom` when a newsroom is selected:

```ruby
# Example: admin posts index
def index
  @posts = Post.all
  @posts = @posts.for_current_newsroom if Current.newsroom
  @posts = @posts.order(created_at: :desc)
end
```

## Files to Modify

| File | Change |
|------|--------|
| `app/controllers/admin/base_controller.rb` | Add newsroom switcher |
| `app/views/layouts/admin.html.erb` | Add newsroom dropdown to nav |
| Admin content controllers (~10) | Add `.for_current_newsroom` scoping |

## Open Questions

- [ ] Should system admin have a separate layout from newsroom admin?
- [ ] Newsroom creation UI — or is that migration/rake-task only for now?
- [ ] How should cross-newsroom content appear? Newsroom badge on each row?
