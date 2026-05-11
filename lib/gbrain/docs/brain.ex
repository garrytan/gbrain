defmodule GBrain.Docs.Brain do
  @moduledoc """
  Customer-facing brain docs, served by the marketing site at
  `/docs/brain/*`. Pages live under `priv/content/docs/brain/` —
  markdown with YAML frontmatter for rendered HTML, anything else
  (images, etc.) as passthrough assets.

  Add a page = drop a `.md` file in `priv/content/docs/brain/`. The
  filename's basename becomes the slug; `index.md` is the section
  landing page.

  This module is a thin `use Sitepress.Site` wrapper — see
  [`lib/sitepress.ex`](../../sitepress.ex) for the generated API
  (`pages/0`, `get/1`, `children/1`, `siblings/1`, `parent/1`).
  """

  use Sitepress.Site, root: "priv/content/docs/brain"
end
