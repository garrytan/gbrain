defmodule Mix.Tasks.Gbrain.Smoke.BrainHarness do
  @moduledoc """
  End-to-end smoke: attach a brain to a harness and drive a roundtrip.

      BRAIN=<id> HARNESS=<id> mix gbrain.smoke.brain_harness

  What it does, in order:

    1. Mints a fresh external client on the brain
       (`Memories.create_external_client/2`). This does the OAuth
       client-credentials registration against the upstream gbrain
       inside the brain's container.
    2. Calls `Harnesses.attach_mcp_server/4` to write the connection
       into the harness's openclaw config. From inside the harness
       container that means `openclaw mcp set brain-<id> '<config>'`.
    3. Lists the harness's mcp servers and asserts the new entry is
       there.
    4. Drives a single agent turn through the harness asking it to
       `put_page` then `get_page` against the attached brain.
    5. Verifies the page exists in the brain
       (`Memories.list_pages/1` filter + log).
    6. Prints PASS / FAIL with timing.

  Run after provisioning both via the workspace UI. Idempotent —
  re-running creates a fresh connection each time. Cleanup is your
  problem (revoke via the Connections page, or destroy the smoke
  brain + harness when you're done).

  This task is the CLI face of the runbook in
  `docs/runbooks/brain-harness-smoke.md`; if you're new to the wire,
  read that first.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Drive a brain ↔ harness MCP roundtrip"

  @smoke_title "smoke-#{:erlang.unique_integer([:positive])}"
  @smoke_content "hello from the harness — #{DateTime.utc_now() |> DateTime.to_iso8601()}"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    brain_id = parse_id!("BRAIN")
    harness_id = parse_id!("HARNESS")

    brain =
      GBrain.Memories.get(brain_id) ||
        Mix.raise("No brain with id #{brain_id}. Have you provisioned one?")

    harness =
      GBrain.Harnesses.get(harness_id) ||
        Mix.raise("No harness with id #{harness_id}. Have you provisioned one?")

    info("brain:    #{brain.name} (id=#{brain.id})")
    info("harness:  #{harness.name} (id=#{harness.id})")
    info("")

    started_at = System.monotonic_time(:millisecond)

    with :ok <- step_mint_connection(brain, harness),
         :ok <- step_attach(brain, harness),
         :ok <- step_assert_mcp_list(harness, brain.id),
         :ok <- step_drive_roundtrip(harness, brain),
         :ok <- step_verify_page(brain) do
      elapsed = System.monotonic_time(:millisecond) - started_at
      info("")
      info("✓ PASS in #{elapsed} ms")
      :ok
    else
      {:fail, label, detail} ->
        elapsed = System.monotonic_time(:millisecond) - started_at
        IO.puts(:stderr, "")
        IO.puts(:stderr, "✗ FAIL at: #{label}")
        IO.puts(:stderr, "  #{inspect(detail)}")
        IO.puts(:stderr, "  (#{elapsed} ms before failing)")
        exit({:shutdown, 1})
    end
  end

  # ── Step 1: mint connection ───────────────────────────────────────

  defp step_mint_connection(brain, harness) do
    name = "smoke→#{harness.name}-#{:erlang.unique_integer([:positive])}"
    info("[1/5] Minting connection '#{name}' on brain")

    case GBrain.Memories.create_external_client(brain, name) do
      {:ok, raw_token, client} ->
        Process.put(:smoke_token, raw_token)
        Process.put(:smoke_client, client)
        info("      → token gb_ext_…#{String.slice(raw_token, -6, 6)}")
        :ok

      {:error, reason} ->
        {:fail, "mint connection", reason}
    end
  end

  # ── Step 2: attach the brain to the harness ───────────────────────

  defp step_attach(brain, harness) do
    info("[2/5] Wiring harness's openclaw to talk to brain")
    token = Process.get(:smoke_token)
    tenant_sse_url = "#{tenant_base_url()}/brains/#{brain.id}/sse"

    case GBrain.Harnesses.attach_mcp_server(
           harness,
           "brain-#{brain.id}",
           tenant_sse_url,
           token
         ) do
      {:ok, _output} ->
        info("      → openclaw mcp set brain-#{brain.id} <config>")
        :ok

      {:error, reason} ->
        {:fail, "attach", reason}
    end
  end

  # ── Step 3: assert openclaw sees the entry ────────────────────────

  defp step_assert_mcp_list(harness, brain_id) do
    info("[3/5] Asserting harness's openclaw lists the new entry")
    slug = "brain-#{brain_id}"

    case GBrain.Harnesses.exec(harness, ["openclaw", "mcp", "list"]) do
      {:ok, output} ->
        if String.contains?(output, slug) do
          info("      → '#{slug}' present")
          :ok
        else
          {:fail, "mcp list missing slug", %{slug: slug, output: output}}
        end

      {:error, reason} ->
        {:fail, "mcp list", reason}
    end
  end

  # ── Step 4: drive a put_page through the agent ────────────────────

  defp step_drive_roundtrip(harness, brain) do
    info("[4/5] Driving the agent: put_page + get_page")

    msg = """
    Use the brain-#{brain.id} MCP server. Save a new page titled \
    "#{@smoke_title}" with the exact body "#{@smoke_content}" \
    under inbox/. Then read it back to confirm.
    """

    cmd = [
      "openclaw",
      "agent",
      "--session-id",
      "smoke-#{brain.id}",
      "--thinking",
      "minimal",
      "-m",
      msg
    ]

    case GBrain.Harnesses.exec(harness, cmd) do
      {:ok, output} ->
        info("      → agent replied (#{byte_size(output)} bytes)")
        :ok

      {:error, reason} ->
        {:fail, "agent call", reason}
    end
  end

  # ── Step 5: verify the page on the brain side ─────────────────────

  defp step_verify_page(brain) do
    info("[5/5] Checking the brain for the page")

    case GBrain.Memories.list_pages(brain) do
      {:ok, pages} when is_list(pages) ->
        match =
          Enum.find(pages, fn p ->
            title = Map.get(p, "title") || Map.get(p, :title) || ""
            String.contains?(title, @smoke_title)
          end)

        if match do
          info("      → found: #{inspect(Map.take(match, ["title", "slug", :title, :slug]))}")
          :ok
        else
          {:fail, "page not found in brain",
           %{
             expected_title: @smoke_title,
             page_count: length(pages),
             titles: Enum.map(pages, &(Map.get(&1, "title") || Map.get(&1, :title)))
           }}
        end

      other ->
        {:fail, "list_pages", other}
    end
  end

  # ── Helpers ───────────────────────────────────────────────────────

  defp tenant_base_url do
    case Application.get_env(:gbrain, :inference)[:tenant_base_url] do
      url when is_binary(url) and url != "" -> String.trim_trailing(url, "/")
      _ -> "http://host.docker.internal:4300"
    end
  end

  defp parse_id!(var) do
    case System.get_env(var) do
      nil ->
        Mix.raise("Pass #{var}=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("#{var} must be a positive integer (got #{inspect(str)})")
        end
    end
  end

  defp info(msg), do: IO.puts(msg)
end
