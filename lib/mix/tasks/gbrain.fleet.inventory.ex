defmodule Mix.Tasks.Gbrain.Fleet.Inventory do
  @moduledoc """
  Print every brain in the system with its entitled runtime spec
  (from the entitlement) and its currently-deployed spec (from the
  machine row). Same scan as `/ministry/machines/inventory`.

      mix gbrain.fleet.inventory                # full table
      mix gbrain.fleet.inventory --distribution # frequency counts only

  Read-only. Use this to audit what's running before planning a
  fleet migration; pair with `mix gbrain.fleet.drift` once you know
  what should be migrated.

  Implementation lives in `GBrain.Fleet.Inventory`.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Print the fleet inventory — every brain's entitled + running runtime spec"

  @switches [distribution: :boolean]

  @impl Mix.Task
  def run(args) do
    {opts, _} = OptionParser.parse!(args, strict: @switches)

    Mix.Task.run("app.start")

    rows = GBrain.Fleet.Inventory.snapshot()

    if Keyword.get(opts, :distribution) do
      print_distributions(rows)
    else
      print_table(rows)
    end
  end

  defp print_table([]) do
    Mix.shell().info("[inventory] no brains in the system.")
  end

  defp print_table(rows) do
    Mix.shell().info("[inventory] #{length(rows)} brain(s):")

    Enum.each(rows, fn r ->
      org_label = r.org && " (#{r.org.name})"

      Mix.shell().info("\n  brain #{r.harness.id} #{inspect(r.harness.name)}#{org_label}")

      Mix.shell().info(
        "    plan         #{inspect(r.entitled.plan_id)}  " <>
          "status #{inspect(r.running.status)}"
      )

      Mix.shell().info(
        "    image        entitled=#{inspect(r.entitled.docker_image)}\n" <>
          "                 running=#{inspect(r.running.image_ref)}"
      )

      Mix.shell().info(
        "    size         entitled=#{inspect(r.entitled.fly_size)}  " <>
          "running=#{inspect(r.running.fly_size)}"
      )

      Mix.shell().info(
        "    memory_mb    entitled=#{inspect(r.entitled.memory_mb)}  " <>
          "running=#{inspect(r.running.memory_mb)}"
      )

      Mix.shell().info(
        "    volume_gb    entitled=#{inspect(r.entitled.volume_gb)}  " <>
          "running=#{inspect(r.running.volume_gb)}"
      )
    end)
  end

  defp print_distributions(rows) do
    Mix.shell().info("[inventory] frequency counts across #{length(rows)} brain(s):\n")

    print_dist(
      "by runtime image",
      GBrain.Fleet.Inventory.distribution_sorted(rows, [:running, :image_ref])
    )

    print_dist(
      "by fly size",
      GBrain.Fleet.Inventory.distribution_sorted(rows, [:running, :fly_size])
    )

    print_dist(
      "by memory_mb",
      GBrain.Fleet.Inventory.distribution_sorted(rows, [:running, :memory_mb])
    )

    print_dist(
      "by plan_id",
      GBrain.Fleet.Inventory.distribution_sorted(rows, [:entitled, :plan_id])
    )
  end

  defp print_dist(_title, []), do: :ok

  defp print_dist(title, rows) do
    Mix.shell().info("  #{title}")

    Enum.each(rows, fn {key, count} ->
      Mix.shell().info("    #{String.pad_leading(Integer.to_string(count), 4)}  #{inspect(key)}")
    end)

    Mix.shell().info("")
  end
end
