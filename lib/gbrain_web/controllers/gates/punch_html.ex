defmodule GBrainWeb.Gates.PunchHTML do
  @moduledoc """
  HTML view for the gate-punch page (`GBrainWeb.Gates.PunchController`).
  Co-located template in `punch_html/show.html.heex`.
  """

  use GBrainWeb, :html

  embed_templates "punch_html/*"
end
