defmodule Mix.Tasks.Gbrain.Promo.Mint do
  @moduledoc """
  Mint one or more single-use promo URLs. Each URL provisions a comp
  harness entitled to a `priv/plans/<plan_id>/plan.md` tier — the plan
  itself declares the inference semantics (e.g. the `bring-your-own-key`
  plan flags `inference.bring_your_own_key: true` so the proxy uses
  the customer's key instead of the mothership's).

      mix gbrain.promo.mint                          # one bring-your-own-key / 30d link
      mix gbrain.promo.mint COUNT=200 LABEL=hackathon-2026
      mix gbrain.promo.mint COUNT=10 PLAN=researcher TRIAL_DAYS=14
      ./gb production mix gbrain.promo.mint COUNT=200 LABEL=launch-day

  Env vars:

    * `COUNT`      (optional, default 1)                       — how many links to mint
    * `LABEL`      (optional)                                  — human note on each row
    * `PLAN`       (optional, default `bring-your-own-key`)    — plan id slug
    * `TRIAL_DAYS` (optional, default 14)                      — days after redemption
                                                                 the entitlement expires
    * `BASE_URL`   (optional)                                  — override the URL prefix
                                                                 in the printed output

  Output: prints one URL per line, ready to paste into a sheet or
  hand off to the distribution list.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain, GBrainWeb]

  alias GBrain.Plans
  alias GBrain.Promos

  @shortdoc "Mint single-use promo URLs that provision a comp harness"

  @default_plan_id "bring-your-own-key"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    count = env_int("COUNT", 1)
    plan_id = System.get_env("PLAN") || @default_plan_id
    trial_days = env_int("TRIAL_DAYS", 14)
    label = System.get_env("LABEL")
    base_url = base_url()

    unless Plans.get(plan_id) do
      Mix.raise("Unknown PLAN=#{plan_id}. Known: #{Enum.map_join(Plans.all(), ", ", & &1.id)}")
    end

    Mix.shell().info(
      IO.ANSI.bright() <>
        "Minting #{count} #{plan_id} promo link(s), #{trial_days}d trial" <>
        IO.ANSI.reset()
    )

    for _ <- 1..count do
      attrs = %{
        "plan_id" => plan_id,
        "trial_days" => trial_days,
        "label" => label
      }

      case Promos.mint(attrs) do
        {:ok, link} ->
          Mix.shell().info("#{base_url}/gratis/#{link.token}")

        {:error, cs} ->
          Mix.raise("Mint failed: #{inspect(cs.errors)}")
      end
    end

    :ok
  end

  defp env_int(name, default) do
    case System.get_env(name) do
      nil ->
        default

      raw ->
        case Integer.parse(raw) do
          {n, ""} when n >= 0 -> n
          _ -> Mix.raise("#{name} must be a non-negative integer, got #{inspect(raw)}")
        end
    end
  end

  defp base_url do
    case System.get_env("BASE_URL") do
      url when is_binary(url) and url != "" -> String.trim_trailing(url, "/")
      _ -> String.trim_trailing(GBrainWeb.Endpoint.url(), "/")
    end
  end
end
