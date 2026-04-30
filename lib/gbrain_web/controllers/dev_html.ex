defmodule GBrainWeb.DevHTML do
  @moduledoc """
  HTML view for the `/dev` console. Compiled in every env so the module
  reference resolves; the *route* that uses it is only mounted when
  `:dev_routes` is true.
  """
  use GBrainWeb, :html

  embed_templates "dev_html/*"

  # Sort key for the Docs section on /dev. Top-level guides (CLAUDE.md,
  # PLAN.md) first because that's where someone new to the codebase
  # starts; runbooks next (load-bearing operational stuff); then
  # general docs and plans last (lots of files, less critical).
  def doc_group_order({"Top", _}), do: 0
  def doc_group_order({"Runbooks", _}), do: 1
  def doc_group_order({"Docs", _}), do: 2
  def doc_group_order({"Plans", _}), do: 3
  def doc_group_order({_other, _}), do: 9
end
