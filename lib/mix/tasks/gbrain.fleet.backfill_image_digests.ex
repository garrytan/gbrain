defmodule Mix.Tasks.Gbrain.Fleet.BackfillImageDigests do
  @moduledoc """
  Backfill `machine.image_ref` with the resolved digest the platform
  actually pulled, for every existing machine.

      mix gbrain.fleet.backfill_image_digests          # dry-run
      mix gbrain.fleet.backfill_image_digests --apply  # write changes

  Why: before #258, `image_ref` carried the tag string the mothership
  asked the platform to pull (`registry.fly.io/runtime:latest`). Two
  brains created at different times under the same `:latest` could
  land on different digests, and the row couldn't tell them apart.
  This task reads each machine's live state from the platform
  (`inspect_machine/2`), composes the content-addressed form
  (`<image>@sha256:…`), and writes it back. Drift detection then
  becomes a meaningful content-addressed comparison.

  Idempotent: skips rows whose `image_ref` already carries an
  `@sha256:` digest. Safe to re-run after each operator action.
  Read-only against the platform (one GET per machine); the only
  writes are to `machines.image_ref`.

  Designed to run on every target after the change ships:

      ./gb staging    mix gbrain.fleet.backfill_image_digests --apply
      ./gb production mix gbrain.fleet.backfill_image_digests --apply

  Machines that have no `external_id` (never provisioned) and
  machines on adapters that don't surface a digest are reported but
  not modified.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Backfill machine.image_ref with platform-resolved digests"

  @switches [apply: :boolean]

  @impl Mix.Task
  def run(args) do
    {opts, _, invalid} = OptionParser.parse(args, strict: @switches)
    if invalid != [], do: Mix.raise("Unknown options: #{inspect(invalid)}")

    apply? = Keyword.get(opts, :apply, false)
    Mix.Task.run("app.start")

    machines = GBrain.Repo.all(GBrain.Machines.Machine)
    total = length(machines)

    info("[backfill] #{total} machines — #{if apply?, do: "APPLYING", else: "dry-run"}")

    {touched, skipped, errored} =
      Enum.reduce(machines, {0, 0, 0}, fn machine, {t, s, e} ->
        case process_machine(machine, apply?) do
          :touched -> {t + 1, s, e}
          :skipped -> {t, s + 1, e}
          :errored -> {t, s, e + 1}
        end
      end)

    info("")

    info(
      "[backfill] done — touched=#{touched} skipped=#{skipped} errored=#{errored} (of #{total})"
    )

    if errored > 0, do: Mix.raise("[backfill] #{errored} machine(s) hit errors — see log above")
    :ok
  end

  # Returns :touched, :skipped, or :errored. Public for tests.
  @doc false
  def process_machine(machine, apply?) do
    cond do
      is_nil(machine.external_id) ->
        info("  ##{machine.id} skip — no external_id (never provisioned)")
        :skipped

      already_has_digest?(machine.image_ref) ->
        info("  ##{machine.id} skip — already digest-pinned (#{trunc_str(machine.image_ref)})")
        :skipped

      true ->
        case fetch_resolved_image_ref(machine) do
          {:ok, nil} ->
            info("  ##{machine.id} skip — platform did not return a digest")
            :skipped

          {:ok, resolved} ->
            current = machine.image_ref || "(unset)"
            info("  ##{machine.id} touch — #{trunc_str(current)} → #{trunc_str(resolved)}")

            if apply? do
              case GBrain.Machines.store_image_ref(machine, resolved) do
                {:ok, _} ->
                  :touched

                {:error, cs} ->
                  info("  ##{machine.id} ERROR — store_image_ref: #{inspect(cs.errors)}")
                  :errored
              end
            else
              :touched
            end

          {:error, reason} ->
            info("  ##{machine.id} ERROR — inspect_machine: #{inspect(reason)}")
            :errored
        end
    end
  end

  # The composite string the create-machine path now writes carries
  # `@sha256:`. If we see that on the row, the backfill has nothing
  # to add — skipping keeps the task safe to re-run repeatedly.
  defp already_has_digest?(nil), do: false

  defp already_has_digest?(ref) when is_binary(ref),
    do: String.contains?(ref, "@sha256:")

  defp already_has_digest?(_), do: false

  defp fetch_resolved_image_ref(machine), do: GBrain.Machines.resolve_image_ref(machine)

  defp trunc_str(nil), do: "(nil)"

  defp trunc_str(s) when is_binary(s) do
    if String.length(s) > 80, do: String.slice(s, 0, 77) <> "...", else: s
  end

  defp info(msg), do: Mix.shell().info(msg)
end
