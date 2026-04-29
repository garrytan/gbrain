defmodule GBrainWeb.DevHTML do
  @moduledoc """
  HTML view for the `/dev` console. Compiled in every env so the module
  reference resolves; the *route* that uses it is only mounted when
  `:dev_routes` is true.
  """
  use GBrainWeb, :html

  embed_templates "dev_html/*"
end
