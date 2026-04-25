# frozen_string_literal: true

# Base for public-facing outlet controllers. Subclass this for any
# anonymous-visitor read endpoint (homepage, posts index, search, etc.).
#
# Inherits the full ApplicationController stack (auth, gate, outlet
# resolution, IP enforcement). Only difference vs ApplicationController:
# **view-path bridge** — view templates live at the un-namespaced
# `app/views/<name>/` paths, not `app/views/outlet/<name>/`. This keeps
# the controller move from churning every ERB partial reference.
#
# Why bridge instead of moving views: a future PR can `git mv` the views
# under app/views/outlet/ to match the controller layout. For now, every
# ERB `render "pages/foo"` would need a path update — out of scope for
# this refactor. The bridge is the small surface change.
class Outlet::BaseController < ApplicationController
  # Resolve view templates from the un-namespaced path first, with fallback
  # to the namespaced path. So Outlet::PostsController#show renders
  # `app/views/posts/show.html.erb`, but a future
  # `app/views/outlet/posts/show.html.erb` would also be found — letting
  # us add per-outlet view overrides incrementally without touching every
  # subclass.
  #
  # `local_prefixes` is the documented Rails hook that feeds `_prefixes`,
  # so this composes cleanly with `prepend_view_path` (used by per-outlet
  # view themes) instead of fighting it like a `_prefixes` override would.
  #
  # Why guard the base case: Rails computes `_prefixes` as
  # `parent._prefixes + local_prefixes`. Without the guard,
  # `Outlet::BaseController.local_prefixes` would map `["outlet/base"]` to
  # `["base", "outlet/base"]`, and that "base" entry would flow into every
  # subclass's `_prefixes` via the parent chain — costing one stat per
  # view miss for `app/views/base/<action>` (which never exists). The
  # guard returns the un-mapped super for the base only.
  def self.local_prefixes
    return super if self == Outlet::BaseController
    super.flat_map { |p| [p.sub(%r{\Aoutlet/}, ""), p] }.uniq
  end
end
